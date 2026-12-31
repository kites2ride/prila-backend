import { normalizeIP } from '@fastify/rate-limit';
import { Schema, model } from 'mongoose';
import { AppError } from '../../lib/errors.js';

/**
 * 5 failed admin logins for one email from one client IP within the window => that email + IP is locked for 15 minutes.
 * Not per email alone: anybody who knows an admin's email could then keep that admin locked out.
 */
export const ADMIN_MAX_FAILURES = 5;
export const ADMIN_LOCK_MS = 15 * 60_000;
const WINDOW_MS = 15 * 60_000;

const adminLoginAttemptSchema = new Schema({
  /**
   * The lockout key `<ip>|<email>` (see lockoutKey), not a bare email. The field keeps its old name because production
   * already has a unique index on `email`: one combined value per email + IP fits it without a migration. Rows from
   * before this change hold a bare email, never match a key, and expire by TTL within 15 minutes.
   * Unknown emails get a row too, so attackers learn nothing.
   */
  email: { type: String, required: true, unique: true },
  failures: { type: Number, default: 0 },
  windowStart: { type: Date, required: true },
  lockedUntil: { type: Date },
  /** TTL: the row disappears on its own once neither the window nor a lock is relevant. */
  expiresAt: { type: Date, required: true },
});
adminLoginAttemptSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const AdminLoginAttempt = model('AdminLoginAttempt', adminLoginAttemptSchema);

/** `ip` is `req.ip` (honours TRUST_PROXY_IPS), normalised like the rate limiter's key: IPv6 per /64. An IP has no `|`. */
export function lockoutKey(email: string, ip: string): string {
  return `${normalizeIP(ip)}|${email.trim().toLowerCase().slice(0, 254)}`;
}

/** Throws 429 ADMIN_LOCKED while this email + IP is locked (same message for known and unknown emails). */
export async function assertAdminNotLocked(email: string, ip: string): Promise<void> {
  const row = await AdminLoginAttempt.findOne({ email: lockoutKey(email, ip) }).select('lockedUntil').lean();
  if (row?.lockedUntil && row.lockedUntil.getTime() > Date.now()) {
    throw new AppError('ADMIN_LOCKED', 'Too many failed attempts. Try again later.', 429);
  }
}

/** Returns true when this failure is the one that locks the email + IP. */
export async function recordAdminLoginFailure(email: string, ip: string): Promise<boolean> {
  const key = lockoutKey(email, ip);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + WINDOW_MS);
  const cut = new Date(now.getTime() - WINDOW_MS);
  const inc = () =>
    AdminLoginAttempt.findOneAndUpdate(
      { email: key, windowStart: { $gt: cut } },
      { $inc: { failures: 1 }, $set: { expiresAt } },
      { returnDocument: 'after' },
    );
  let row = await inc();
  if (!row) {
    try {
      row = await AdminLoginAttempt.findOneAndUpdate(
        { email: key },
        { $set: { failures: 1, windowStart: now, expiresAt }, $unset: { lockedUntil: 1 } },
        { upsert: true, returnDocument: 'after' },
      );
    } catch {
      row = await inc(); // lost an upsert race: the other request created the row
    }
  }
  if (row && row.failures >= ADMIN_MAX_FAILURES && !(row.lockedUntil && row.lockedUntil.getTime() > now.getTime())) {
    const lockedUntil = new Date(now.getTime() + ADMIN_LOCK_MS);
    await AdminLoginAttempt.updateOne({ email: key }, { $set: { lockedUntil, expiresAt: lockedUntil } });
    return true;
  }
  return false;
}

export async function clearAdminLoginFailures(email: string, ip: string): Promise<void> {
  await AdminLoginAttempt.deleteOne({ email: lockoutKey(email, ip) });
}
