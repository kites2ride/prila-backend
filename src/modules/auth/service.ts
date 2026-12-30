import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { dummyHash, isHashed, verifyPassword } from '../../lib/password.js';

function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}
import type { FastifyInstance } from 'fastify';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { OtpChallenge, OtpPhoneLimit, Pilot, RefreshToken, Rider } from './model.js';
import { assertAdminNotLocked, clearAdminLoginFailures, recordAdminLoginFailure } from './adminLockout.js';
import { assertTokenClaims } from '../../plugins/auth.js';
import { assertGlobalSmsAvailable, sendOtpSms } from './sms.js';
import { isCustomerProfileComplete } from './riderProfile.js';
import { generateCode } from '../referrals/service.js';
import { assertPhoneNotDeleted } from './phoneHistory.js';

/** Best effort at signup; /referrals/me creates the code lazily if this ever fails. */
async function ensureReferralCode(kind: 'CUSTOMER' | 'PILOT', userId: string) {
  try {
    await generateCode(kind, userId);
  } catch {
    /* lazy generation covers it */
  }
}

const OTP_MAX_ATTEMPTS = 5;
const OTP_WINDOW_MS = 60 * 60_000;
const OTP_TTL_MS = 5 * 60_000;

function hashOtp(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

export function normalizePhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 10) return `+91${digits}`;
  if (phone.startsWith('+')) return phone;
  return `+${digits}`;
}

/**
 * Per-IP hourly request counter (SMS-pumping guard). In-memory: per instance, a best-effort burst limiter.
 * Bounded: at the cap the OLDEST entries are evicted (Map keeps insertion order; a refreshed window re-inserts its key
 * at the end), so a flood of fresh IPs can never wipe the counters of everyone else.
 */
const ipHits = new Map<string, { count: number; resetAt: number }>();
let ipMapMax = 50_000;
export function resetOtpIpLimiter(): void {
  ipHits.clear();
}
/** Test hook: shrink the IP map cap and inspect it. */
export function _otpIpLimiterForTests(max?: number) {
  if (max !== undefined) ipMapMax = max;
  return ipHits;
}
function assertIpAllowed(ip: string | undefined, now: number): void {
  if (!ip) return;
  const max = env().OTP_IP_MAX_PER_HOUR;
  const hit = ipHits.get(ip);
  if (!hit || hit.resetAt <= now) {
    if (hit) ipHits.delete(ip);
    while (ipHits.size >= ipMapMax) {
      const oldest = ipHits.keys().next().value;
      if (oldest === undefined) break;
      ipHits.delete(oldest);
    }
    ipHits.set(ip, { count: 1, resetAt: now + OTP_WINDOW_MS });
    return;
  }
  if (hit.count >= max) {
    const retryAfterSec = Math.ceil((hit.resetAt - now) / 1000);
    throw new AppError('OTP_RATE_LIMITED', 'Too many OTP requests from this device. Try again later.', 429, { retryAfterSec });
  }
  hit.count += 1;
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * Atomically claim one unit of a rolling 24h per-phone budget (`send` = codes sent, `fail` = wrong guesses).
 * One single-document pipeline upsert: if the window is older than 24h it restarts at 1, otherwise the counter is
 * incremented only while below `max`. Survives restarts and is safe across instances.
 * Returns null when claimed, or the seconds until the window frees up when the budget is spent.
 */
async function claimDailyBudget(phone: string, kind: 'send' | 'fail', max: number, now: number): Promise<number | null> {
  const startF = kind === 'send' ? 'sendWindowStart' : 'failWindowStart';
  const countF = kind === 'send' ? 'sendCount' : 'failCount';
  const okF = kind === 'send' ? '_sendOk' : '_failOk';
  const nowD = new Date(now);
  const fresh = { $and: [{ $ne: [{ $type: `$${startF}` }, 'missing'] }, { $gt: [`$${startF}`, new Date(now - DAY_MS)] }] };
  const pipeline = [
    { $set: { [okF]: { $or: [{ $not: [fresh] }, { $lt: [{ $ifNull: [`$${countF}`, 0] }, max] }] }, _fresh: fresh } },
    {
      $set: {
        [startF]: { $cond: ['$_fresh', `$${startF}`, nowD] },
        [countF]: { $cond: ['$_fresh', { $cond: [`$${okF}`, { $add: [{ $ifNull: [`$${countF}`, 0] }, 1] }, `$${countF}`] }, 1] },
        touchedAt: nowD,
      },
    },
    { $unset: '_fresh' },
  ];
  const run = () =>
    OtpPhoneLimit.collection.findOneAndUpdate({ phone }, pipeline, { upsert: true, returnDocument: 'after' });
  let doc;
  try {
    doc = await run();
  } catch (err) {
    // Two first-ever requests raced on the unique phone index: the doc exists now, retry once.
    if ((err as { code?: number }).code !== 11000) throw err;
    doc = await run();
  }
  if (!doc) return null;
  const ok = (doc as Record<string, unknown>)[okF] !== false;
  await OtpPhoneLimit.collection.updateOne({ _id: doc._id }, { $unset: { [okF]: '' } });
  if (ok) return null;
  const start = ((doc as Record<string, unknown>)[startF] as Date | undefined)?.getTime() ?? now;
  return Math.max(1, Math.ceil((start + DAY_MS - now) / 1000));
}

/** Give back a send unit (the SMS never went out, or the hourly / cooldown throttle rejected the request). */
async function refundDailySend(phone: string): Promise<void> {
  await OtpPhoneLimit.updateOne({ phone, sendCount: { $gt: 0 } }, { $inc: { sendCount: -1 } });
}

/** 429 OTP_LOCKED while the phone has spent its 24h wrong-guess budget (read only). */
async function assertNotFailLocked(phone: string, now: number): Promise<void> {
  if (env().OTP_MAX_FAILED_PER_DAY <= 0) return;
  const lim = await OtpPhoneLimit.findOne({ phone }).select('failWindowStart failCount').lean();
  const start = lim?.failWindowStart?.getTime();
  if (start !== undefined && now - start < DAY_MS && (lim?.failCount ?? 0) >= env().OTP_MAX_FAILED_PER_DAY) {
    const retryAfterSec = Math.max(1, Math.ceil((start + DAY_MS - now) / 1000));
    throw new AppError('OTP_LOCKED', 'Too many wrong codes. Try again later.', 429, { retryAfterSec });
  }
}

/** Demo flags are honoured outside production only. In production they are ignored entirely. */
function demoFlagsAllowed(): boolean {
  return env().NODE_ENV !== 'production';
}

export function isDemoPhone(phone: string): boolean {
  const e = env();
  return /^\d{4}$/.test(e.DEMO_OTP_CODE) && e.DEMO_OTP_PHONES.includes(phone);
}

export async function requestOtp(
  app: FastifyInstance,
  input: { phone: string; app: 'customer' | 'pilot' },
  ctx: { ip?: string } = {},
) {
  const e = env();
  const phone = normalizePhone(input.phone);
  const demoPhone = isDemoPhone(phone);
  // SMS-wallet guard: only real Indian mobiles (+91 then 6-9 and 9 more digits) may ever trigger an SMS. Refused before
  // any DB write or provider call. Allowlisted demo numbers are exempt (they never get an SMS).
  if (!demoPhone && !/^\+91[6-9]\d{9}$/.test(phone)) {
    throw new AppError('INVALID_PHONE', 'Enter a valid 10-digit Indian mobile number', 400);
  }
  // Allowlisted QA / Play-review numbers get the fixed code and no SMS; every other number gets a random one.
  const code = demoPhone ? e.DEMO_OTP_CODE : randomInt(1000, 10000).toString();
  const now = Date.now();
  const expiresAt = new Date(now + OTP_TTL_MS);
  const cooldownMs = e.OTP_RESEND_COOLDOWN_SEC * 1000;

  assertIpAllowed(ctx.ip, now);
  // Allowlisted demo (Play-review) numbers are exempt from both 24h caps so reviewers can never be locked out.
  if (!demoPhone) await assertNotFailLocked(phone, now);
  // Global daily SMS cap (OTP_GLOBAL_MAX_PER_DAY): refuse early, before any per-phone budget is spent. Demo numbers
  // send no SMS, so they neither count nor get blocked. The atomic claim itself happens right before the MSG91 call.
  if (!demoPhone) await assertGlobalSmsAvailable(app.log, now);

  // Rolling 24h per-phone send cap (not reset by anything but time). 0 = off. Demo numbers send no SMS: exempt.
  if (!demoPhone && e.OTP_MAX_SENDS_PER_DAY > 0) {
    const retryAfterSec = await claimDailyBudget(phone, 'send', e.OTP_MAX_SENDS_PER_DAY, now);
    if (retryAfterSec !== null) {
      throw new AppError('OTP_REQUEST_LIMIT', 'Too many OTP requests. Try again later.', 429, { retryAfterSec });
    }
  }
  try {
    return await issueOtpChallenge(app, { phone, app: input.app, code, demoPhone, now, expiresAt, cooldownMs });
  } catch (err) {
    if (!demoPhone && e.OTP_MAX_SENDS_PER_DAY > 0) await refundDailySend(phone);
    throw err;
  }
}

async function issueOtpChallenge(
  app: FastifyInstance,
  input: { phone: string; app: 'customer' | 'pilot'; code: string; demoPhone: boolean; now: number; expiresAt: Date; cooldownMs: number },
) {
  const e = env();
  const { phone, code, demoPhone, now, expiresAt, cooldownMs } = input;
  // Per-phone throttle: resend cooldown + at most OTP_MAX_REQUESTS_PER_HOUR codes per phone+app per hour.
  // Re-requesting a code resets the 5-guess budget, so without this cap an attacker could request/guess forever
  // (and bots could drain SMS credits).
  const existing = await OtpChallenge.findOne({ phone, app: input.app });
  let challengeId: unknown;
  if (existing?.windowStartedAt && now - existing.windowStartedAt.getTime() < OTP_WINDOW_MS) {
    const filter: Record<string, unknown> = { _id: existing._id, requestCount: { $lt: e.OTP_MAX_REQUESTS_PER_HOUR } };
    if (cooldownMs > 0) {
      filter.$or = [{ lastSentAt: { $exists: false } }, { lastSentAt: null }, { lastSentAt: { $lte: new Date(now - cooldownMs) } }];
    }
    const updated = await OtpChallenge.findOneAndUpdate(
      filter,
      { $set: { codeHash: hashOtp(code), expiresAt, attempts: 0, lastSentAt: new Date(now) }, $inc: { requestCount: 1 } },
      { returnDocument: 'after' },
    );
    if (!updated) {
      const latest = await OtpChallenge.findById(existing._id);
      if (latest && latest.requestCount >= e.OTP_MAX_REQUESTS_PER_HOUR) {
        const retryAfterSec = Math.max(1, Math.ceil(((latest.windowStartedAt?.getTime() ?? now) + OTP_WINDOW_MS - now) / 1000));
        throw new AppError('OTP_REQUEST_LIMIT', 'Too many OTP requests. Try again later.', 429, { retryAfterSec });
      }
      const sentAt = latest?.lastSentAt?.getTime() ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((sentAt + cooldownMs - now) / 1000));
      throw new AppError('OTP_COOLDOWN', `Please wait ${retryAfterSec}s before requesting another OTP.`, 429, { retryAfterSec });
    }
    challengeId = updated._id;
  } else {
    await OtpChallenge.deleteMany({ phone, app: input.app });
    const created = await OtpChallenge.create({
      phone,
      app: input.app,
      codeHash: hashOtp(code),
      expiresAt,
      requestCount: 1,
      windowStartedAt: new Date(now),
      lastSentAt: new Date(now),
    });
    challengeId = created._id;
  }

  if (!demoPhone) {
    try {
      await sendOtpSms(phone, code, app.log);
    } catch (err) {
      // The user got nothing: do not make them wait out the resend cooldown.
      await OtpChallenge.updateOne({ _id: challengeId }, { $unset: { lastSentAt: 1 } });
      throw err;
    }
  }

  const payload: { expiresInSec: number; debugCode?: string } = { expiresInSec: OTP_TTL_MS / 1000 };
  // The OTP is only ever echoed outside production, and only when a dev flag is explicitly on.
  if (demoFlagsAllowed() && (e.ALLOW_OTP_DEBUG || e.DEMO_OTP_AUTOFILL)) {
    payload.debugCode = code;
  }
  return payload;
}

export async function verifyOtp(
  app: FastifyInstance,
  input: { phone: string; app: 'customer' | 'pilot'; code: string },
) {
  const phone = normalizePhone(input.phone);
  if (env().DEMO_OTP_ANY_CODE && demoFlagsAllowed()) {
    // Non-production demo mode only: any code logs in. Ignored in production.
    await OtpChallenge.deleteMany({ phone, app: input.app });
  } else {
    const challenge = await OtpChallenge.findOne({ phone, app: input.app }).sort({ createdAt: -1 });
    if (!challenge || challenge.expiresAt.getTime() < Date.now()) {
      throw new AppError('OTP_EXPIRED', 'OTP expired or not found', 400);
    }
    // Atomic attempt budget: every guess claims one attempt with a conditional $inc BEFORE the code is compared,
    // so parallel requests cannot all read attempts=0 and slip past the limit.
    const claimed = await OtpChallenge.findOneAndUpdate(
      { _id: challenge._id, attempts: { $lt: OTP_MAX_ATTEMPTS } },
      { $inc: { attempts: 1 } },
      { returnDocument: 'after' },
    );
    if (!claimed) throw new AppError('OTP_LOCKED', 'Too many attempts', 429);

    // Rolling 24h guess budget per phone, which a resend does NOT reset. Claimed atomically before the compare
    // (parallel guesses cannot overshoot); a successful login clears it below.
    // 0 = off; demo numbers exempt.
    const failCap = env().OTP_MAX_FAILED_PER_DAY;
    const lockedForSec =
      failCap > 0 && !isDemoPhone(phone) ? await claimDailyBudget(phone, 'fail', failCap, Date.now()) : null;
    if (lockedForSec !== null) {
      throw new AppError('OTP_LOCKED', 'Too many wrong codes. Try again later.', 429, { retryAfterSec: lockedForSec });
    }

    if (!safeEqual(claimed.codeHash, hashOtp(input.code))) {
      throw new AppError('OTP_INVALID', 'Invalid OTP', 400);
    }

    // Single use: only the request that actually deletes the challenge may log in.
    const consumed = await OtpChallenge.deleteOne({ _id: challenge._id });
    if (consumed.deletedCount !== 1) throw new AppError('OTP_INVALID', 'Invalid OTP', 400);
    await OtpChallenge.deleteMany({ phone, app: input.app });
    await OtpPhoneLimit.updateOne({ phone }, { $set: { failCount: 0 }, $unset: { failWindowStart: 1 } });
  }

  if (input.app === 'customer') {
    // Deleted-number lockout: checked only here, after the code is proven, so it cannot be used to enumerate phones.
    await assertPhoneNotDeleted(phone);
    let rider = await Rider.findOne({ phone });
    let created = false;
    if (!rider) {
      rider = await Rider.create({ phone });
      created = true;
      await ensureReferralCode('CUSTOMER', rider._id.toString());
    }
    if (rider.isDeleted || rider.status === 'deleted') throw new AppError('ACCOUNT_DELETED', 'Account deleted', 403);
    if (rider.status !== 'active') throw new AppError('ACCOUNT_SUSPENDED', 'Account suspended', 403);
    const tokens = await issueUserTokens(app, { userId: rider._id.toString(), typ: 'access' });
    const profileCompleted = isCustomerProfileComplete(rider);
    // New, or profile setup abandoned half-way: the app must show Basic Details.
    const isNewUser = created || !profileCompleted;
    return { ...tokens, isNewUser, profileCompleted };
  }

  let pilot = await Pilot.findOne({ phone });
  if (!pilot) {
    pilot = await Pilot.create({ phone });
    await ensureReferralCode('PILOT', pilot._id.toString());
  }
  if (pilot.status !== 'active') throw new AppError('ACCOUNT_SUSPENDED', 'Account suspended', 403);
  return issueUserTokens(app, { userId: pilot._id.toString(), typ: 'pilot' });
}

async function issueUserTokens(
  app: FastifyInstance,
  claims: { userId: string; typ: 'access' | 'pilot'; familyId?: string },
) {
  const e = env();
  const jti = randomUUID();
  const familyId = claims.familyId ?? randomUUID();
  const accessToken = await app.jwt.sign(
    { sub: claims.userId, typ: claims.typ },
    { expiresIn: e.JWT_ACCESS_TTL },
  );
  const refreshToken = await app.jwt.sign(
    { sub: claims.userId, typ: claims.typ, jti },
    { expiresIn: e.JWT_REFRESH_TTL },
  );

  const refreshMs = parseDurationMs(e.JWT_REFRESH_TTL);
  await RefreshToken.create({
    jti,
    userId: claims.userId,
    typ: claims.typ,
    familyId,
    expiresAt: new Date(Date.now() + refreshMs),
  });

  return {
    accessToken,
    refreshToken,
    tokenType: 'Bearer',
    expiresIn: parseDurationMs(e.JWT_ACCESS_TTL) / 1000,
    typ: claims.typ,
    userId: claims.userId,
  };
}

export async function refreshTokens(app: FastifyInstance, refreshToken: string) {
  let decoded: { sub: string; typ: string; jti?: string };
  try {
    decoded = await app.jwt.verify<{ sub: string; typ: string; jti?: string; iss?: string; aud?: string | string[] }>(refreshToken);
    assertTokenClaims(decoded);
  } catch {
    throw new AppError('UNAUTHORIZED', 'Invalid refresh token', 401);
  }

  if ((decoded.typ !== 'access' && decoded.typ !== 'pilot') || !decoded.jti) {
    throw new AppError('UNAUTHORIZED', 'Invalid refresh token type', 401);
  }

  const stored = await RefreshToken.findOne({ jti: decoded.jti });
  if (stored?.revokedAt && stored.revokedBy === 'rotation' && Date.now() - stored.revokedAt.getTime() > REUSE_GRACE_MS) {
    // An already-rotated token is being replayed: it was stolen (or the client is broken). Kill every live session
    // of this user in this app so the thief's freshly rotated token dies too; the real user simply logs in again.
    await RefreshToken.updateMany(
      { userId: stored.userId, typ: stored.typ, revokedAt: { $exists: false } },
      { $set: { revokedAt: new Date(), revokedBy: 'reuse' } },
    );
    throw new AppError('UNAUTHORIZED', 'Refresh token revoked or expired', 401);
  }
  if (!stored || stored.revokedAt || stored.expiresAt.getTime() < Date.now()) {
    throw new AppError('UNAUTHORIZED', 'Refresh token revoked or expired', 401);
  }

  // A suspended / deleted account cannot keep minting tokens.
  const account =
    decoded.typ === 'pilot'
      ? await Pilot.findById(decoded.sub).select('status').lean()
      : await Rider.findById(decoded.sub).select('status').lean();
  if (!account || account.status === 'deleted') throw new AppError('UNAUTHORIZED', 'Account not found', 401);
  if (account.status !== 'active') throw new AppError('ACCOUNT_SUSPENDED', 'Account suspended', 403);

  // Atomic rotation: of two parallel refreshes with the same token only one wins.
  const rotated = await RefreshToken.updateOne({ jti: decoded.jti, revokedAt: { $exists: false } }, { $set: { revokedAt: new Date(), revokedBy: 'rotation' } });
  if (rotated.modifiedCount !== 1) throw new AppError('UNAUTHORIZED', 'Refresh token revoked or expired', 401);

  return issueUserTokens(app, {
    userId: decoded.sub,
    typ: decoded.typ as 'access' | 'pilot',
    familyId: stored.familyId ?? undefined,
  });
}

/** A rotated token replayed within this window is treated as a client race, not theft. */
const REUSE_GRACE_MS = 10_000;

/** Logout: revokes the presented refresh token. Idempotent: unknown / invalid / already-revoked tokens still succeed. */
export async function logout(app: FastifyInstance, refreshToken: string, accessUser?: { sub: string; typ: string }) {
  try {
    const decoded = await app.jwt.verify<{ sub: string; typ: string; jti?: string; iss?: string; aud?: string | string[] }>(refreshToken);
    assertTokenClaims(decoded);
    if (decoded.jti && (decoded.typ === 'access' || decoded.typ === 'pilot')) {
      // When called with an access token, only that user's own refresh token may be revoked.
      if (accessUser && accessUser.sub !== decoded.sub) return { loggedOut: true };
      await RefreshToken.updateOne(
        { jti: decoded.jti, revokedAt: { $exists: false } },
        { $set: { revokedAt: new Date(), revokedBy: 'logout' } },
      );
    }
  } catch {
    /* invalid / expired token: nothing to revoke */
  }
  return { loggedOut: true };
}

export async function adminLogin(app: FastifyInstance, email: string, password: string) {
  await assertAdminNotLocked(email);
  const logins = env().ADMIN_LOGINS;
  const expected = logins[email.toLowerCase()] ?? logins[email];
  // Always run one full hash check (a dummy for unknown emails) so timing does not reveal valid emails.
  const stored = expected ?? (await dummyHash());
  const valid = isHashed(stored)
    ? await verifyPassword(password, stored)
    : // Plaintext values are accepted outside production only (env validation rejects them there).
      expected !== undefined && safeEqual(password, expected);
  if (!expected || !valid) {
    await recordAdminLoginFailure(email);
    throw new AppError('UNAUTHORIZED', 'Invalid credentials', 401);
  }
  await clearAdminLoginFailures(email);

  // `jti` identifies this session so POST /admin/auth/logout can revoke exactly this token server-side.
  const accessToken = await app.jwt.sign(
    { sub: email.toLowerCase(), typ: 'admin', jti: randomUUID() },
    { expiresIn: env().JWT_ADMIN_TTL },
  );

  return {
    accessToken,
    tokenType: 'Bearer',
    expiresIn: parseDurationMs(env().JWT_ADMIN_TTL) / 1000,
    typ: 'admin' as const,
    email: email.toLowerCase(),
  };
}

/** Supports 15m, 8h, 30d style strings used by @fastify/jwt */
export function parseDurationMs(ttl: string): number {
  const m = /^(\d+)([smhd])$/.exec(ttl.trim());
  if (!m) return 15 * 60_000;
  const n = Number(m[1]);
  const unit = m[2];
  switch (unit) {
    case 's':
      return n * 1000;
    case 'm':
      return n * 60_000;
    case 'h':
      return n * 3_600_000;
    case 'd':
      return n * 86_400_000;
    default:
      return 15 * 60_000;
  }
}

/** Revoke every refresh token of a rider / pilot (call when suspending or deleting the account). */
export async function revokeAllRefreshTokens(userId: string): Promise<number> {
  const res = await RefreshToken.updateMany({ userId, revokedAt: { $exists: false } }, { $set: { revokedAt: new Date(), revokedBy: 'admin' } });
  return res.modifiedCount;
}
