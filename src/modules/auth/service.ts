import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { dummyHash, isHashed, verifyPassword } from '../../lib/password.js';

function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}
import type { FastifyInstance } from 'fastify';
import { Types } from 'mongoose';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { OtpChallenge, OtpPhoneLimit, Pilot, RefreshToken, Rider } from './model.js';
import { assertAdminNotLocked, clearAdminLoginFailures, recordAdminLoginFailure } from './adminLockout.js';
import { assertTokenClaims } from '../../plugins/auth.js';
import { sendOtpSms } from './sms.js';
import { isCustomerProfileComplete } from './riderProfile.js';
import { generateCode } from '../referrals/service.js';
import { assertPhoneNotDeleted, assertPilotPhoneNotBanned } from './phoneHistory.js';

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

/**
 * Fixed `_id` of a phone's challenge in one app. Mongo keeps `_id` unique, so of several first requests arriving together
 * only one can create the row (a new unique index could fail to build on duplicates already stored).
 */
function challengeId(phone: string, app: 'customer' | 'pilot'): Types.ObjectId {
  return new Types.ObjectId(createHash('sha256').update(`otp:${app}:${phone}`).digest('hex').slice(0, 24));
}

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
 * Per-IP hourly counter of OTP codes sent (SMS-pumping guard). In-memory: per instance, a best-effort burst limiter.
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
/** One IPv6 customer owns a whole /64 (2^64 addresses), so IPv6 clients are counted per /64, not per address. */
export function otpIpKey(ip: string): string {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return v4[1]!;
  if (!isIPv6(ip)) return ip;
  const [head = '', tail] = ip.split('%')[0]!.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const full = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${full.slice(0, 4).map((h) => parseInt(h, 16).toString(16)).join(':')}::/64`;
}
/** The code never went out (cooldown, per-phone cap, SMS failure): it does not count against the IP. */
function refundIp(ip: string | undefined): void {
  const hit = ip ? ipHits.get(otpIpKey(ip)) : undefined;
  if (hit && hit.count > 0) hit.count -= 1;
}
function assertIpAllowed(rawIp: string | undefined, now: number): void {
  if (!rawIp) return;
  const ip = otpIpKey(rawIp);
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

/** Atomic single-document upsert on the phone's limit row (safe across instances, survives restarts). */
async function updatePhoneLimit(phone: string, pipeline: Record<string, unknown>[]): Promise<Record<string, unknown>> {
  const run = () =>
    OtpPhoneLimit.collection.findOneAndUpdate({ phone }, pipeline, { upsert: true, returnDocument: 'after' });
  try {
    return ((await run()) ?? {}) as Record<string, unknown>;
  } catch (err) {
    // Two first-ever requests raced on the unique phone index: the doc exists now, retry once.
    if ((err as { code?: number }).code !== 11000) throw err;
    return ((await run()) ?? {}) as Record<string, unknown>;
  }
}

/** How often a phone past its daily send cap may still get a code. */
const OVER_CAP_SEND_EVERY_MS = 60 * 60_000;

/**
 * Atomically claim one code from the phone's rolling 24h send budget. Past the budget, one code per hour is still
 * allowed: a hard stop would let anyone who knows a number request its codes and lock the owner out for a day.
 * Throws 429 OTP_REQUEST_LIMIT, or returns how to give the unit back when no SMS went out.
 */
async function claimPhoneSend(phone: string, max: number, now: number): Promise<() => Promise<void>> {
  const nowD = new Date(now);
  const doc = await updatePhoneLimit(phone, [
    { $set: { _fresh: { $gt: [{ $ifNull: ['$sendWindowStart', null] }, new Date(now - DAY_MS)] } } },
    {
      $set: {
        sendWindowStart: { $cond: ['$_fresh', '$sendWindowStart', nowD] },
        // Counts one past `max` at most: that value means "over the cap".
        sendCount: { $cond: ['$_fresh', { $min: [{ $add: [{ $ifNull: ['$sendCount', 0] }, 1] }, max + 1] }, 1] },
        touchedAt: nowD,
      },
    },
    { $unset: '_fresh' },
  ]);
  if (((doc.sendCount as number | undefined) ?? 0) <= max) {
    return async () => {
      await OtpPhoneLimit.updateOne({ phone, sendCount: { $gt: 0 } }, { $inc: { sendCount: -1 } });
    };
  }
  const hourly = await OtpPhoneLimit.updateOne(
    { phone, $or: [{ overCapSentAt: null }, { overCapSentAt: { $lte: new Date(now - OVER_CAP_SEND_EVERY_MS) } }] },
    { $set: { overCapSentAt: nowD } },
  );
  if (hourly.modifiedCount === 1) {
    return async () => {
      await OtpPhoneLimit.updateOne({ phone, overCapSentAt: nowD }, { $unset: { overCapSentAt: 1 } });
    };
  }
  const last = (doc.overCapSentAt as Date | undefined)?.getTime() ?? now;
  throw new AppError('OTP_REQUEST_LIMIT', 'Too many OTP requests. Try again later.', 429, {
    retryAfterSec: Math.max(1, Math.ceil((last + OVER_CAP_SEND_EVERY_MS - now) / 1000)),
  });
}

function failLockedError(until: number, now: number): AppError {
  return new AppError('OTP_LOCKED', 'Too many wrong codes. Try again later.', 429, {
    retryAfterSec: Math.max(1, Math.ceil((until - now) / 1000)),
  });
}

/** 429 OTP_LOCKED while the phone is in its wrong-code cooldown (read only). */
async function assertNotFailLocked(phone: string, now: number): Promise<void> {
  if (env().OTP_MAX_FAILED_PER_DAY <= 0) return;
  const lim = await OtpPhoneLimit.findOne({ phone }).select('failLockedUntil').lean();
  const until = lim?.failLockedUntil?.getTime() ?? 0;
  if (until > now) throw failLockedError(until, now);
}

/**
 * Atomically claim one guess (before the code is compared, so parallel guesses cannot overshoot). The guess that uses up
 * the budget starts a cooldown of OTP_FAIL_LOCK_MINUTES; once it is over the count starts again. A resend never resets
 * the count, a successful login does.
 */
async function claimGuess(phone: string, max: number, now: number): Promise<void> {
  const nowD = new Date(now);
  const lockUntil = new Date(now + env().OTP_FAIL_LOCK_MINUTES * 60_000);
  const count = { $ifNull: ['$failCount', 0] };
  const doc = await updatePhoneLimit(phone, [
    { $set: { _locked: { $gt: [{ $ifNull: ['$failLockedUntil', null] }, nowD] } } },
    {
      $set: {
        // Still counting: younger than 24h and the budget is not used up (used up + not locked = the cooldown is over).
        _fresh: { $and: [{ $gt: [{ $ifNull: ['$failWindowStart', null] }, new Date(now - DAY_MS)] }, { $lt: [count, max] }] },
      },
    },
    {
      $set: {
        failWindowStart: { $cond: [{ $or: ['$_locked', '$_fresh'] }, '$failWindowStart', nowD] },
        failCount: { $cond: ['$_locked', { $add: [max, 1] }, { $cond: ['$_fresh', { $add: [count, 1] }, 1] }] },
        touchedAt: nowD,
      },
    },
    { $set: { failLockedUntil: { $cond: ['$_locked', '$failLockedUntil', { $cond: [{ $gte: ['$failCount', max] }, lockUntil, null] }] } } },
    { $unset: ['_fresh', '_locked'] },
  ]);
  // Only a claim made while already locked reads back max + 1.
  if (((doc.failCount as number | undefined) ?? 0) > max) {
    throw failLockedError((doc.failLockedUntil as Date | undefined)?.getTime() ?? now, now);
  }
}

/** Demo flags are honoured outside production only. In production they are ignored entirely. */
function demoFlagsAllowed(): boolean {
  return env().NODE_ENV !== 'production';
}

export function isDemoPhone(phone: string): boolean {
  const e = env();
  return /^\d+$/.test(e.DEMO_OTP_CODE) && e.DEMO_OTP_CODE.length === e.OTP_LENGTH && e.DEMO_OTP_PHONES.includes(phone);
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
  const code = demoPhone ? e.DEMO_OTP_CODE : randomInt(10 ** (e.OTP_LENGTH - 1), 10 ** e.OTP_LENGTH).toString();
  const now = Date.now();
  const expiresAt = new Date(now + OTP_TTL_MS);
  const cooldownMs = e.OTP_RESEND_COOLDOWN_SEC * 1000;

  // Allowlisted demo (Play-review) numbers are exempt from both per-phone caps so reviewers can never be locked out.
  if (!demoPhone) await assertNotFailLocked(phone, now);
  assertIpAllowed(ctx.ip, now);
  let refundSend: (() => Promise<void>) | null = null;
  try {
    if (!demoPhone && e.OTP_MAX_SENDS_PER_DAY > 0) refundSend = await claimPhoneSend(phone, e.OTP_MAX_SENDS_PER_DAY, now);
    return await issueOtpChallenge(app, { phone, app: input.app, code, demoPhone, now, expiresAt, cooldownMs });
  } catch (err) {
    // No code went out (hourly / cooldown throttle, SMS failure): give both budgets back.
    refundIp(ctx.ip);
    await refundSend?.();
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
  const id = challengeId(phone, input.app);
  let existing = await OtpChallenge.findOne({ phone, app: input.app }).sort({ createdAt: -1 });
  if (!existing?.windowStartedAt || now - existing.windowStartedAt.getTime() >= OTP_WINDOW_MS) existing = null;
  let sentId: unknown = id;
  if (!existing) {
    // First code of this hour. Several requests at once: one starts the window, the others then meet the cooldown below.
    try {
      await OtpChallenge.findOneAndUpdate(
        { _id: id, $or: [{ windowStartedAt: null }, { windowStartedAt: { $lte: new Date(now - OTP_WINDOW_MS) } }] },
        {
          $set: {
            phone,
            app: input.app,
            codeHash: hashOtp(code),
            expiresAt,
            attempts: 0,
            requestCount: 1,
            windowStartedAt: new Date(now),
            lastSentAt: new Date(now),
          },
        },
        { upsert: true },
      );
      await OtpChallenge.deleteMany({ phone, app: input.app, _id: { $ne: id } });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      existing = await OtpChallenge.findById(id);
      // The other request's code was used in this very moment: nothing may be sent that is not stored.
      if (!existing) throw new AppError('OTP_COOLDOWN', 'Please wait 1s before requesting another OTP.', 429, { retryAfterSec: 1 });
    }
  }
  if (existing) {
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
    sentId = updated._id;
  }

  if (!demoPhone) {
    try {
      await sendOtpSms(phone, code, app.log);
    } catch (err) {
      // The user got nothing: do not make them wait out the resend cooldown.
      await OtpChallenge.updateOne({ _id: sentId }, { $unset: { lastSentAt: 1 } });
      throw err;
    }
  }

  // `codeLength` lets the apps draw the right number of boxes.
  const payload: { expiresInSec: number; codeLength: number; debugCode?: string } = { expiresInSec: OTP_TTL_MS / 1000, codeLength: e.OTP_LENGTH };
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

    // Guess budget per phone, which a resend does NOT reset: after OTP_MAX_FAILED_PER_DAY wrong codes the phone cools down
    // for OTP_FAIL_LOCK_MINUTES. A successful login clears it below. 0 = off; demo numbers exempt.
    const failCap = env().OTP_MAX_FAILED_PER_DAY;
    if (failCap > 0 && !isDemoPhone(phone)) await claimGuess(phone, failCap, Date.now());

    if (!safeEqual(claimed.codeHash, hashOtp(input.code))) {
      throw new AppError('OTP_INVALID', 'Invalid OTP', 400);
    }

    // Single use: only the request that actually deletes the challenge may log in.
    const consumed = await OtpChallenge.deleteOne({ _id: challenge._id });
    if (consumed.deletedCount !== 1) throw new AppError('OTP_INVALID', 'Invalid OTP', 400);
    await OtpChallenge.deleteMany({ phone, app: input.app });
    await OtpPhoneLimit.updateOne({ phone }, { $set: { failCount: 0 }, $unset: { failWindowStart: 1, failLockedUntil: 1 } });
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

  // A banned pilot cannot delete the account and sign up again with the same number.
  await assertPilotPhoneNotBanned(phone);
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
  claims: { userId: string; typ: 'access' | 'pilot'; familyId?: string; jti?: string },
) {
  const e = env();
  const jti = claims.jti ?? randomUUID();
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
  }).catch((err: { code?: number }) => {
    // A repeated refresh hands out the same successor again: its record is already there.
    if (!(claims.jti && err.code === 11000)) throw err;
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

  const stored = await RefreshToken.findOne({ jti: decoded.jti }).lean();
  if (!stored || stored.expiresAt.getTime() < Date.now()) throw refreshRejected();
  // Replaced because nobody had used it, yet here it is: two holders. Only a rotated token may be replayed (below).
  if (stored.revokedAt && stored.revokedBy === 'superseded') await rejectReusedToken(stored);
  if (stored.revokedAt && stored.revokedBy !== 'rotation') throw refreshRejected();

  // A suspended / deleted account cannot keep minting tokens.
  const account =
    decoded.typ === 'pilot'
      ? await Pilot.findById(decoded.sub).select('status').lean()
      : await Rider.findById(decoded.sub).select('status').lean();
  if (!account || account.status === 'deleted') throw new AppError('UNAUTHORIZED', 'Account not found', 401);
  if (account.status !== 'active') throw new AppError('ACCOUNT_SUSPENDED', 'Account suspended', 403);

  // Atomic rotation: of two parallel refreshes with the same token only one rotates it. The successor's id is saved in
  // the same write, so the other one (and a retry after a lost answer) is given that same successor.
  let jti: string = randomUUID();
  const rotated = stored.revokedAt
    ? null
    : await RefreshToken.updateOne(
        { jti: decoded.jti, revokedAt: { $exists: false } },
        { $set: { revokedAt: new Date(), revokedBy: 'rotation', replacedBy: jti } },
      );
  if (rotated?.modifiedCount !== 1) jti = await successorForReplay(decoded.jti);

  return issueUserTokens(app, {
    userId: decoded.sub,
    typ: decoded.typ as 'access' | 'pilot',
    familyId: stored.familyId ?? undefined,
    jti,
  });
}

/** A rotated token replayed within this window is treated as a client race, not theft. */
const REUSE_GRACE_MS = 10_000;
/** How long a lost answer can be recovered by sending the old token again. */
const LOST_ANSWER_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Each recovery adds one link to the chain; a real phone never gets near this. */
const MAX_SUPERSEDED_LINKS = 50;

const refreshRejected = () => new AppError('UNAUTHORIZED', 'Refresh token revoked or expired', 401);

/**
 * A used-up token came back and its successor is in use too: it was stolen (or the client is broken). Kill every live
 * session of this user in this app so the thief's token dies as well; the real user simply logs in again.
 */
async function rejectReusedToken(token: { userId: unknown; typ: string }): Promise<never> {
  await RefreshToken.updateMany(
    { userId: token.userId, typ: token.typ, revokedAt: { $exists: false } } as never,
    { $set: { revokedAt: new Date(), revokedBy: 'reuse' } },
  );
  throw refreshRejected();
}

/**
 * An already-rotated refresh token was presented again. On a weak network the answer to the first refresh is often lost,
 * so the app still holds the old token: as long as nobody has used the successor, the app gets a session back.
 * - within REUSE_GRACE_MS: the same successor again (parallel requests, instant retry);
 * - later, up to LOST_ANSWER_WINDOW_MS: the unused successor is replaced, so if somebody does hold it, using it exposes
 *   the theft (`rejectReusedToken`);
 * - successor already used, too old, or a token from before `replacedBy` existed: theft, as before.
 * Returns the `jti` to issue.
 */
async function successorForReplay(jti: string): Promise<string> {
  const first = await RefreshToken.findOne({ jti }).lean();
  // Logged out / revoked by a parallel request.
  if (!first?.revokedAt || first.revokedBy !== 'rotation') throw refreshRejected();
  let link = first;
  for (let i = 0; i < MAX_SUPERSEDED_LINKS && link.replacedBy; i++) {
    const next = await RefreshToken.findOne({ jti: link.replacedBy }).lean();
    if (next?.revokedAt) {
      if (next.revokedBy !== 'superseded') break; // used, logged out or revoked
      link = next;
      continue;
    }
    if (Date.now() - link.revokedAt!.getTime() <= REUSE_GRACE_MS) return link.replacedBy;
    if (Date.now() - first.revokedAt.getTime() > LOST_ANSWER_WINDOW_MS) break;
    if (!next) return link.replacedBy; // the server stopped between the rotation and saving the successor
    const fresh = randomUUID();
    const replaced = await RefreshToken.updateOne(
      { jti: next.jti, revokedAt: { $exists: false } },
      { $set: { revokedAt: new Date(), revokedBy: 'superseded', replacedBy: fresh } },
    );
    if (replaced.modifiedCount === 1) return fresh;
    // Changed at this very moment: look at the same link again.
  }
  if (Date.now() - first.revokedAt.getTime() <= REUSE_GRACE_MS) throw refreshRejected();
  return rejectReusedToken(first);
}

/** The person signed out or deleted the account: their live connections end now, not when the access token expires. */
export async function closeLiveSockets(app: FastifyInstance, role: 'rider' | 'pilot', id: string) {
  if (!app.io) return;
  const { disconnectUserSockets } = await import('../socket/index.js');
  disconnectUserSockets(app.io, role, id);
}

/** Logout: revokes the presented refresh token. Idempotent: unknown / invalid / already-revoked tokens still succeed. */
export async function logout(app: FastifyInstance, refreshToken: string, accessUser?: { sub: string; typ: string }) {
  try {
    const decoded = await app.jwt.verify<{ sub: string; typ: string; jti?: string; iss?: string; aud?: string | string[] }>(refreshToken);
    assertTokenClaims(decoded);
    if (decoded.jti && (decoded.typ === 'access' || decoded.typ === 'pilot')) {
      // When called with an access token, only that user's own refresh token may be revoked.
      if (accessUser && accessUser.sub !== decoded.sub) return { loggedOut: true };
      // The app may still hold an already-rotated token (lost answer): end the unused successor too, or it could be revived.
      let jti: string | null | undefined = decoded.jti;
      for (let i = 0; i <= MAX_SUPERSEDED_LINKS && jti; i++) {
        const out = await RefreshToken.updateOne(
          { jti, revokedAt: { $exists: false } },
          { $set: { revokedAt: new Date(), revokedBy: 'logout' } },
        );
        if (out.modifiedCount === 1) break;
        const old: { revokedBy?: string | null; replacedBy?: string | null } | null = await RefreshToken.findOne({ jti }).select('revokedBy replacedBy').lean();
        if (i > 0 && old?.revokedBy !== 'superseded') break; // the successor was used: another holder's session, not ours
        jti = old?.replacedBy;
      }
      await closeLiveSockets(app, decoded.typ === 'pilot' ? 'pilot' : 'rider', decoded.sub);
    }
  } catch {
    /* invalid / expired token: nothing to revoke */
  }
  return { loggedOut: true };
}

export async function adminLogin(app: FastifyInstance, email: string, password: string, ip: string) {
  await assertAdminNotLocked(email, ip);
  const logins = env().ADMIN_LOGINS;
  const expected = logins[email.toLowerCase()] ?? logins[email];
  // Always run one full hash check (a dummy for unknown emails) so timing does not reveal valid emails.
  const stored = expected ?? (await dummyHash());
  const valid = isHashed(stored)
    ? await verifyPassword(password, stored)
    : // Plaintext values are accepted outside production only (env validation rejects them there).
      expected !== undefined && safeEqual(password, expected);
  if (!expected || !valid) {
    if (await recordAdminLoginFailure(email, ip)) {
      // Several of these close together = guessing from many IPs (each IP has its own lock). No email or IP in the log.
      app.log.warn({ knownAdmin: expected !== undefined }, 'admin login locked after repeated failures');
    }
    throw new AppError('UNAUTHORIZED', 'Invalid credentials', 401);
  }
  await clearAdminLoginFailures(email, ip);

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
