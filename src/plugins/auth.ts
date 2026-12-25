import fjwt from '@fastify/jwt';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';
import { TtlCache } from '../lib/cache.js';
import { Pilot, RevokedToken, Rider } from '../modules/auth/model.js';

export type JwtTyp = 'access' | 'pilot' | 'admin';

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { sub: string; typ: JwtTyp; jti?: string; fam?: string; iss?: string; aud?: string | string[] };
    user: { sub: string; typ: JwtTyp; jti?: string; fam?: string; iss?: string; aud?: string | string[]; exp?: number };
  }
}

export const JWT_ISSUER = 'prila-api';
export const JWT_ALGORITHM = 'HS256' as const;
/** Audience per token type: a token minted for one app is not valid for another even though they share a secret. */
export const JWT_AUDIENCE: Record<JwtTyp, string> = {
  access: 'prila-rider',
  pilot: 'prila-pilot',
  admin: 'prila-admin',
};

export async function registerJwt(app: FastifyInstance): Promise<void> {
  await app.register(fjwt, {
    secret: env().JWT_SECRET,
    // HS256 pinned for both directions: no `none`, no algorithm confusion.
    sign: { algorithm: JWT_ALGORITHM, iss: JWT_ISSUER },
    verify: { algorithms: [JWT_ALGORITHM] },
  });
  // Every token gets the audience that matches its `typ`, whoever signs it (login, refresh, tests).
  const jwt = app.jwt as unknown as { sign: (payload: Record<string, unknown>, ...rest: unknown[]) => unknown };
  const rawSign = jwt.sign.bind(app.jwt);
  jwt.sign = (payload, ...rest) => {
    const typ = payload?.typ as JwtTyp | undefined;
    const withAud = payload && !payload.aud && typ && JWT_AUDIENCE[typ] ? { ...payload, aud: JWT_AUDIENCE[typ] } : payload;
    return rawSign(withAud, ...rest);
  };
}

/**
 * Checks iss / aud of a verified token. Mismatches are always rejected. Tokens that carry neither claim (issued before
 * this hardening) are accepted unless JWT_REQUIRE_CLAIMS=true, so a deploy does not log every user out; flip the flag
 * once the longest refresh TTL has passed.
 */
export function assertTokenClaims(user: { typ?: string; iss?: string; aud?: string | string[] }): void {
  const requireClaims = env().JWT_REQUIRE_CLAIMS;
  const expectedAud = JWT_AUDIENCE[user.typ as JwtTyp];
  if (!expectedAud) throw new Error('unknown token type');
  if (user.iss === undefined) {
    if (requireClaims) throw new Error('missing iss');
  } else if (user.iss !== JWT_ISSUER) {
    throw new Error('bad iss');
  }
  if (user.aud === undefined) {
    if (requireClaims) throw new Error('missing aud');
  } else {
    const auds = Array.isArray(user.aud) ? user.aud : [user.aud];
    if (!auds.includes(expectedAud)) throw new Error('bad aud');
  }
}

/** Verify the bearer token (signature, HS256, exp) and its iss/aud. Throws 401 on any problem. */
export async function verifyRequestJwt(req: FastifyRequest): Promise<void> {
  try {
    await req.jwtVerify();
    assertTokenClaims(req.user);
  } catch {
    throw new AppError('UNAUTHORIZED', 'Invalid or missing token', 401);
  }
}

/** True when this admin email is still a key of ADMIN_LOGINS (case-insensitive, like login). */
export function isAdminListed(email: string | undefined): boolean {
  if (!email) return false;
  const want = email.trim().toLowerCase();
  return Object.keys(env().ADMIN_LOGINS).some((k) => k.trim().toLowerCase() === want);
}

/** Removed admins lose access on their very next request (and socket connect), not when the 8 h token expires. */
export function assertAdminStillListed(email: string | undefined): void {
  if (!isAdminListed(email)) throw new AppError('UNAUTHORIZED', 'Invalid or missing token', 401);
}

/**
 * Rider / pilot refresh tokens carry a `jti` (their access tokens never do). They must only be accepted by
 * POST /auth/refresh, never as a bearer token on API routes or sockets. Admin tokens also carry a `jti` (used for
 * server-side logout) but there is no admin refresh token, so an admin `jti` is not a refresh marker.
 */
export function isRefreshToken(user: { typ?: string; jti?: string }): boolean {
  return user.typ !== 'admin' && typeof user.jti === 'string' && user.jti.length > 0;
}

/**
 * Revoked admin jtis seen by this process (positive cache only). MongoDB (RevokedToken) is the source of truth, so a
 * logout on another instance is honoured on the very next request here; "not revoked" is never cached.
 */
const revokedAdminCache = new TtlCache(60 * 60_000, 10_000);

/** Hard cap on how long a revocation record is kept (admin tokens never outlive JWT_ADMIN_TTL, default 8 h). */
function adminRevocationCapMs(): number {
  const ttl = /^(\d+)([smhd])$/.exec(env().JWT_ADMIN_TTL.trim());
  const unit = ttl ? ({ s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const)[ttl[2] as 's' | 'm' | 'h' | 'd'] : 0;
  return Math.max(8 * 3_600_000, ttl ? Number(ttl[1]) * unit : 0);
}

export async function isAdminTokenRevoked(jti: string | undefined): Promise<boolean> {
  // Admin tokens issued before jti was added cannot be revoked individually; they expire within JWT_ADMIN_TTL (8 h).
  if (!jti) return false;
  if (revokedAdminCache.get<boolean>(jti)) return true;
  const hit = await RevokedToken.exists({ jti, kind: 'admin' });
  if (!hit) return false;
  revokedAdminCache.set(jti, true);
  return true;
}

/**
 * Revoke one admin token until it would expire (its own `exp`, capped). Idempotent: revoking twice is a no-op.
 * Returns false when the token has no `jti` (legacy token: nothing to revoke, it simply expires).
 */
export async function revokeAdminToken(user: { sub?: string; jti?: string; exp?: number }): Promise<boolean> {
  if (!user.jti) return false;
  const now = Date.now();
  const cap = now + adminRevocationCapMs();
  const expMs = typeof user.exp === 'number' ? user.exp * 1000 : cap;
  const expiresAt = new Date(Math.min(Math.max(expMs, now + 1_000), cap));
  try {
    await RevokedToken.updateOne(
      { jti: user.jti },
      { $setOnInsert: { jti: user.jti, kind: 'admin', sub: user.sub, expiresAt } },
      { upsert: true },
    );
  } catch (err) {
    // Two concurrent logouts of the same token: the other upsert won, which is the outcome we want.
    if ((err as { code?: number }).code !== 11000) throw err;
  }
  revokedAdminCache.set(user.jti, true, Math.max(1_000, expiresAt.getTime() - now));
  return true;
}

/** Admin bearer token still usable: admin still in ADMIN_LOGINS and this token not logged out. Throws 401. */
export async function assertAdminTokenActive(user: { sub?: string; jti?: string }): Promise<void> {
  assertAdminStillListed(user.sub);
  if (await isAdminTokenRevoked(user.jti)) throw new AppError('UNAUTHORIZED', 'Invalid or missing token', 401);
}

/** Positive "account is active" results for a few seconds, so the guard does not hit MongoDB on every request. */
const ACTIVE_TTL_MS = 15_000;
const activeCache = new TtlCache(ACTIVE_TTL_MS, 20_000);

/** Call right after changing an account's status so a suspension applies immediately in this process. */
export function forgetAccountStatus(userId: string): void {
  activeCache.invalidate(`access:${userId}`);
  activeCache.invalidate(`pilot:${userId}`);
}

/** Rider / pilot accounts must still exist and be `active` (suspended or deleted accounts lose live sessions). */
export async function assertAccountActive(typ: 'access' | 'pilot', userId: string): Promise<void> {
  const key = `${typ}:${userId}`;
  if (activeCache.get<boolean>(key)) return;
  const doc =
    typ === 'access'
      ? await Rider.findById(userId).select('status isDeleted').lean()
      : await Pilot.findById(userId).select('status').lean();
  if (!doc || (doc as { isDeleted?: boolean }).isDeleted || doc.status === 'deleted') {
    throw new AppError('UNAUTHORIZED', 'Account not found', 401);
  }
  if (doc.status !== 'active') throw new AppError('ACCOUNT_SUSPENDED', 'Account suspended', 403);
  activeCache.set(key, true);
}

function requireTyp(typ: JwtTyp) {
  return async (req: FastifyRequest, _reply: FastifyReply) => {
    await verifyRequestJwt(req);
    if (isRefreshToken(req.user)) throw new AppError('UNAUTHORIZED', 'Invalid or missing token', 401);
    if (req.user.typ !== typ) {
      throw new AppError('FORBIDDEN', `Requires ${typ} token`, 403);
    }
    if (typ === 'admin') await assertAdminTokenActive(req.user);
    else await assertAccountActive(typ, req.user.sub);
  };
}

export const authenticateRider = requireTyp('access');
export const authenticatePilot = requireTyp('pilot');
export const authenticateAdmin = requireTyp('admin');

/** Rider or pilot access token. */
export async function authenticateAppUser(req: FastifyRequest, _reply: FastifyReply) {
  await verifyRequestJwt(req);
  if (isRefreshToken(req.user)) throw new AppError('UNAUTHORIZED', 'Invalid or missing token', 401);
  if (req.user.typ !== 'access' && req.user.typ !== 'pilot') {
    throw new AppError('FORBIDDEN', 'Requires rider or pilot token', 403);
  }
  await assertAccountActive(req.user.typ, req.user.sub);
}
