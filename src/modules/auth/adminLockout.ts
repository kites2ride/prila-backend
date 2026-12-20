import { Schema, model } from 'mongoose';
import { AppError } from '../../lib/errors.js';

/** 5 failed admin logins for one email within the window => that email is locked for 15 minutes (any IP). */
export const ADMIN_MAX_FAILURES = 5;
export const ADMIN_LOCK_MS = 15 * 60_000;
const WINDOW_MS = 15 * 60_000;

const adminLoginAttemptSchema = new Schema({
  /** Normalised (trimmed, lower-cased) email. Unknown emails get a row too, so attackers learn nothing. */
  email: { type: String, required: true, unique: true },
  failures: { type: Number, default: 0 },
  windowStart: { type: Date, required: true },
  lockedUntil: { type: Date },
  /** TTL: the row disappears on its own once neither the window nor a lock is relevant. */
  expiresAt: { type: Date, required: true },
});
adminLoginAttemptSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const AdminLoginAttempt = model('AdminLoginAttempt', adminLoginAttemptSchema);

export function lockoutKey(email: string): string {
  return email.trim().toLowerCase().slice(0, 254);
}

/** Throws 429 ADMIN_LOCKED while the email is locked (same message for known and unknown emails). */
export async function assertAdminNotLocked(email: string): Promise<void> {
  const row = await AdminLoginAttempt.findOne({ email: lockoutKey(email) }).select('lockedUntil').lean();
  if (row?.lockedUntil && row.lockedUntil.getTime() > Date.now()) {
    throw new AppError('ADMIN_LOCKED', 'Too many failed attempts. Try again later.', 429);
  }
}

export async function recordAdminLoginFailure(email: string): Promise<void> {
  const key = lockoutKey(email);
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
  }
}

export async function clearAdminLoginFailures(email: string): Promise<void> {
  await AdminLoginAttempt.deleteOne({ email: lockoutKey(email) });
}
