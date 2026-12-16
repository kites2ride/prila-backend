import fjwt from '@fastify/jwt';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { env } from '../config/env.js';
import { AppError } from '../lib/errors.js';
import { TtlCache } from '../lib/cache.js';
import { Pilot, Rider } from '../modules/auth/model.js';

export type JwtTyp = 'access' | 'pilot' | 'admin';

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { sub: string; typ: JwtTyp; jti?: string };
    user: { sub: string; typ: JwtTyp; jti?: string };
  }
}

export async function registerJwt(app: FastifyInstance): Promise<void> {
  await app.register(fjwt, {
    secret: env().JWT_SECRET,
  });
}

/**
 * Refresh tokens carry a `jti` (access and admin tokens never do). They must only be accepted by
 * POST /auth/refresh, never as a bearer token on API routes or sockets.
 */
export function isRefreshToken(user: { jti?: string }): boolean {
  return typeof user.jti === 'string' && user.jti.length > 0;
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
    try {
      await req.jwtVerify();
    } catch {
      throw new AppError('UNAUTHORIZED', 'Invalid or missing token', 401);
    }
    if (isRefreshToken(req.user)) throw new AppError('UNAUTHORIZED', 'Invalid or missing token', 401);
    if (req.user.typ !== typ) {
      throw new AppError('FORBIDDEN', `Requires ${typ} token`, 403);
    }
    if (typ !== 'admin') await assertAccountActive(typ, req.user.sub);
  };
}

export const authenticateRider = requireTyp('access');
export const authenticatePilot = requireTyp('pilot');
export const authenticateAdmin = requireTyp('admin');

/** Rider or pilot access token. */
export async function authenticateAppUser(req: FastifyRequest, _reply: FastifyReply) {
  try {
    await req.jwtVerify();
  } catch {
    throw new AppError('UNAUTHORIZED', 'Invalid or missing token', 401);
  }
  if (isRefreshToken(req.user)) throw new AppError('UNAUTHORIZED', 'Invalid or missing token', 401);
  if (req.user.typ !== 'access' && req.user.typ !== 'pilot') {
    throw new AppError('FORBIDDEN', 'Requires rider or pilot token', 403);
  }
  await assertAccountActive(req.user.typ, req.user.sub);
}
