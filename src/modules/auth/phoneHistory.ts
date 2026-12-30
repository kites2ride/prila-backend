import { createHmac } from 'node:crypto';
import { Schema, model, Types } from 'mongoose';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { AdminAuditLog } from '../app/model.js';
import { getCustomerSupportEmail } from '../support/service.js';
import { forgetAccountStatus } from '../../plugins/auth.js';
import { Pilot, Rider } from './model.js';
import { normalizePhone } from './service.js';

/** A deleted customer account may be restored by Admin this many times per phone, ever. */
export const MAX_RESTORES = 1;

/**
 * Per-phone history that outlives account deletion, keyed by `HMAC-SHA256(+91XXXXXXXXXX, PHONE_HISTORY_PEPPER)`.
 * No raw phone number is ever stored here. Deleting an account never clears `restoreCount`, `usedFirstRidePromo` or
 * `usedReferral`: they only ever grow.
 */
const phoneHistorySchema = new Schema(
  {
    phoneHash: { type: String, required: true },
    app: { type: String, enum: ['customer', 'pilot'], default: 'customer' },
    accountStatus: { type: String, enum: ['active', 'deleted'], default: 'active' },
    deletedAt: { type: Date, default: null },
    restoreCount: { type: Number, default: 0 },
    restoredAt: { type: Date, default: null },
    restoredByAdminId: { type: String, default: null },
    /** The account the phone last belonged to (an id, not PII): a restore reactivates exactly this document. */
    riderId: { type: Schema.Types.ObjectId, ref: 'Rider', default: null, index: true },
    usedFirstRidePromo: { type: Boolean, default: false },
    usedReferral: { type: Boolean, default: false },
    /** `app: 'pilot'` rows: the pilot account this number belongs(ed) to, and whether that person is banned. */
    pilotId: { type: Schema.Types.ObjectId, ref: 'Pilot', index: true },
    banned: { type: Boolean },
  },
  { timestamps: true },
);
phoneHistorySchema.index({ app: 1, phoneHash: 1 }, { unique: true });

export const PhoneHistory = model('PhoneHistory', phoneHistorySchema);

export function hashPhone(e164: string): string {
  return createHmac('sha256', env().PHONE_HISTORY_PEPPER).update(e164).digest('hex');
}

export type RestoreState = { canRequestRestore: boolean; restoreLimitReached: boolean; supportEmail: string };

export async function restoreState(restoreCount: number): Promise<RestoreState> {
  return {
    canRequestRestore: restoreCount < MAX_RESTORES,
    restoreLimitReached: restoreCount >= MAX_RESTORES,
    supportEmail: await getCustomerSupportEmail(),
  };
}

/**
 * Account deletion: marks the phone deleted and keeps (never lowers) the promo / referral flags. Upsert, so a phone
 * that never had a record gets one. Returns the restore state the client shows straight away.
 */
export async function markPhoneDeleted(
  e164: string,
  input: { riderId: string; usedFirstRidePromo: boolean; usedReferral: boolean },
): Promise<RestoreState> {
  const doc = await PhoneHistory.findOneAndUpdate(
    { app: 'customer', phoneHash: hashPhone(e164) },
    {
      $set: { accountStatus: 'deleted', deletedAt: new Date(), riderId: new Types.ObjectId(input.riderId) },
      $setOnInsert: { restoreCount: 0 },
      // $max on booleans: false -> true only, a later deletion can never clear a flag.
      $max: { usedFirstRidePromo: input.usedFirstRidePromo, usedReferral: input.usedReferral },
    },
    { upsert: true, returnDocument: 'after' },
  ).lean();
  return restoreState(doc?.restoreCount ?? 0);
}

/**
 * Called by verifyOtp AFTER the code is verified (never on requestOtp: no phone enumeration).
 * Deleted phone: 403 ACCOUNT_DELETED, no tokens, no new account.
 * Restored phone whose account still carries the anonymised `deleted:<id>` placeholder: re-attach the number to it.
 */
export async function assertPhoneNotDeleted(e164: string): Promise<void> {
  const hist = await PhoneHistory.findOne({ app: 'customer', phoneHash: hashPhone(e164) }).lean();
  if (!hist) return;
  if (hist.accountStatus === 'deleted') {
    throw new AppError('ACCOUNT_DELETED', 'This account was deleted', 403, await restoreState(hist.restoreCount ?? 0));
  }
  if (hist.riderId && hist.restoredAt && !(await Rider.exists({ phone: e164 }))) {
    await Rider.updateOne({ _id: hist.riderId, phone: `deleted:${hist.riderId}` }, { $set: { phone: e164 } });
  }
}

/* ───────────────────────── pilots: a ban follows the phone number ───────────────────────── */

/**
 * Remembers (hashed) which pilot account a number belonged to when the account is deleted. `banned`: the pilot was
 * suspended, paused or reported and not cleared yet, so deleting the account must not give them a clean one.
 */
export async function rememberDeletedPilotPhone(pilotId: string, phone: string, banned: boolean): Promise<void> {
  await PhoneHistory.updateOne(
    { app: 'pilot', phoneHash: hashPhone(normalizePhone(phone)) },
    { $set: { pilotId: new Types.ObjectId(pilotId), accountStatus: 'deleted', deletedAt: new Date(), banned } },
    { upsert: true },
  );
}

/** Suspension: bans the pilot's number, also when the account was already deleted (matched by pilot id then). */
export async function banPilotPhone(pilotId: string): Promise<void> {
  const id = new Types.ObjectId(pilotId);
  const pilot = await Pilot.findById(id).select('phone').lean();
  if (pilot && !pilot.phone.startsWith('deleted:')) {
    await PhoneHistory.updateOne(
      { app: 'pilot', phoneHash: hashPhone(normalizePhone(pilot.phone)) },
      { $set: { pilotId: id, banned: true } },
      { upsert: true },
    );
  } else {
    await PhoneHistory.updateMany({ app: 'pilot', pilotId: id }, { $set: { banned: true } });
  }
}

/** Ops cleared the pilot (unsuspend / safety review closed). */
export async function unbanPilotPhone(pilotId: string): Promise<void> {
  await PhoneHistory.updateMany({ app: 'pilot', pilotId: new Types.ObjectId(pilotId) }, { $set: { banned: false } });
}

/** Called by verifyOtp after the code is proven. Same answer as a suspended account; nothing is created. */
export async function assertPilotPhoneNotBanned(e164: string): Promise<void> {
  if (await PhoneHistory.exists({ app: 'pilot', phoneHash: hashPhone(e164), banned: true })) {
    throw new AppError('ACCOUNT_SUSPENDED', 'Account suspended', 403);
  }
}

/** Whether this phone already used its one-time restore (anonymised `deleted:` phones: false). */
export async function isRestoreUsed(e164: string): Promise<boolean> {
  if (!e164.startsWith('+')) return false;
  const hist = await PhoneHistory.findOne({ app: 'customer', phoneHash: hashPhone(e164) }).select('restoreCount').lean();
  return (hist?.restoreCount ?? 0) >= MAX_RESTORES;
}

function serializeAdmin(h: {
  accountStatus?: string | null;
  deletedAt?: Date | null;
  restoreCount?: number | null;
  restoredAt?: Date | null;
  restoredByAdminId?: string | null;
  riderId?: Types.ObjectId | null;
}) {
  const restoreCount = h.restoreCount ?? 0;
  return {
    found: true,
    accountStatus: (h.accountStatus ?? 'active') as 'active' | 'deleted',
    deletedAt: h.deletedAt ?? null,
    restoreCount,
    maxRestores: MAX_RESTORES,
    restoreLimitReached: restoreCount >= MAX_RESTORES,
    canRestore: h.accountStatus === 'deleted' && restoreCount < MAX_RESTORES,
    restoredAt: h.restoredAt ?? null,
    restoredByAdminId: h.restoredByAdminId ?? null,
    riderId: h.riderId ? String(h.riderId) : null,
  };
}

/** Admin lookup by normalized phone (hashed here; the phone itself is not stored or logged). */
export async function adminLookupDeletedPhone(e164: string) {
  const hist = await PhoneHistory.findOne({ app: 'customer', phoneHash: hashPhone(e164) }).lean();
  if (!hist) return { found: false as const };
  return serializeAdmin(hist);
}

/**
 * One-time Admin restore. Atomic: only `accountStatus: 'deleted' && restoreCount < 1` flips to active with
 * restoreCount = 1, so two parallel clicks restore once. Promo / referral flags are left untouched.
 */
export async function adminRestoreAccount(actor: string, target: { phone?: string; riderId?: string }) {
  const filter: Record<string, unknown> = target.phone
    ? { app: 'customer', phoneHash: hashPhone(target.phone) }
    : { app: 'customer', riderId: new Types.ObjectId(target.riderId) };
  const now = new Date();
  const restored = await PhoneHistory.findOneAndUpdate(
    { ...filter, accountStatus: 'deleted', restoreCount: { $lt: MAX_RESTORES } },
    { $set: { accountStatus: 'active', restoredAt: now, restoredByAdminId: actor }, $inc: { restoreCount: 1 } },
    { returnDocument: 'after' },
  ).lean();
  if (!restored) {
    const hist = await PhoneHistory.findOne(filter).lean();
    if (!hist) throw new AppError('NOT_FOUND', 'No deleted account found for this phone', 404);
    if ((hist.restoreCount ?? 0) >= MAX_RESTORES) {
      throw new AppError('RESTORE_LIMIT_REACHED', 'This account was already restored once and cannot be restored again', 409);
    }
    throw new AppError('ACCOUNT_NOT_DELETED', 'This account is not deleted', 409);
  }

  // Reactivate the original account if it still exists (rides / ledger stay linked). Name, email and saved places
  // were erased at deletion and do not come back. The number is re-attached now when Admin typed it, otherwise on
  // the rider's next OTP login (see assertPhoneNotDeleted).
  let riderReactivated = false;
  if (restored.riderId) {
    const phoneFree = target.phone ? !(await Rider.exists({ phone: target.phone })) : false;
    const res = await Rider.updateOne(
      { _id: restored.riderId, status: 'deleted' },
      {
        $set: {
          isDeleted: false,
          status: 'active',
          deletedAt: null,
          ...(phoneFree && target.phone ? { phone: target.phone } : {}),
        },
      },
    );
    riderReactivated = res.modifiedCount === 1;
    forgetAccountStatus(String(restored.riderId));
  }

  // Audit without the raw phone: the hash prefix is enough to correlate with the history record.
  await AdminAuditLog.create({
    actor,
    action: 'rider.restore',
    key: 'rider',
    before: { accountStatus: 'deleted', restoreCount: (restored.restoreCount ?? 1) - 1 },
    after: { accountStatus: 'active', restoreCount: restored.restoreCount },
    meta: {
      riderId: restored.riderId ? String(restored.riderId) : null,
      phoneHashPrefix: restored.phoneHash.slice(0, 12),
      lookupBy: target.phone ? 'phone' : 'riderId',
      riderReactivated,
    },
  });

  return { ...serializeAdmin(restored), riderReactivated };
}
