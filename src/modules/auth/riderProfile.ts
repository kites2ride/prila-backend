import { isRestoreUsed } from './phoneHistory.js';
import { z } from 'zod';
import { HEAVY_QUERY_MAX_MS } from '../../lib/db.js';
import { AppError } from '../../lib/errors.js';
import { getAgeConfig } from '../app/service.js';
import { AdminAuditLog } from '../app/model.js';
import { checkReferralCode, commitReferralCode, getReferralState } from '../referrals/service.js';
import { Rider } from './model.js';
import { rideCountsByRider } from './riderRideHistory.js';
import { ageFromDob, isRiderEligibleForStudentCoupon, type AgeConfig } from './age.js';

/** `YYYY-MM-DD` - a real calendar date. Never an age; age is computed server-side only. */
const dobString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date of birth must be YYYY-MM-DD')
  .refine((v) => {
    const d = new Date(`${v}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'Invalid date of birth');

export const riderProfileSchema = z.object({
  name: z.string().trim().min(2, 'Enter your full name').max(80).optional(),
  gender: z.enum(['female', 'male', 'other']).optional(),
  dob: dobString.optional(),
  /** First-time only: a friend's customer referral code. Blank = none. */
  referralCode: z.string().trim().max(20).optional().or(z.literal('').transform(() => undefined)),
});

export const adminDobSchema = z.object({
  dob: dobString,
  reason: z.string().trim().min(3).max(200),
});

type RiderLean = {
  _id: unknown;
  createdAt?: Date;
  name?: string | null;
  gender?: string | null;
  dob?: Date | null;
  dobLocked?: boolean | null;
  studentStatus?: string | null;
  studentRejectionReason?: string | null;
  studentCollegeName?: string | null;
  studentVerifiedUntil?: Date | null;
};

const dobYmd = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);

/** Student ID state for the Account card. An approved ID past its expiry reads as `expired` so the app offers re-upload. */
function studentFields(rider: RiderLean) {
  const raw = rider.studentStatus ?? 'none';
  const expired = raw === 'approved' && !isRiderEligibleForStudentCoupon(rider);
  return {
    studentStatus: expired ? 'expired' : raw,
    studentCollegeName: rider.studentCollegeName ?? null,
    studentRejectionReason: raw === 'rejected' ? (rider.studentRejectionReason ?? null) : null,
    studentVerifiedUntil: raw === 'approved' ? (rider.studentVerifiedUntil?.toISOString() ?? null) : null,
  };
}

/** The one definition of "finished Basic Details": a real name, a gender and a date of birth. */
export function isCustomerProfileComplete(rider: { name?: string | null; gender?: string | null; dob?: Date | null }) {
  const gender = rider.gender && rider.gender !== 'unspecified' ? rider.gender : null;
  return Boolean(rider.name?.trim() && gender && rider.dob);
}

export function publicRiderProfile(rider: RiderLean, cfg: AgeConfig) {
  const gender = rider.gender && rider.gender !== 'unspecified' ? rider.gender : null;
  return {
    id: String(rider._id),
    createdAt: rider.createdAt,
    name: rider.name ?? null,
    gender,
    dob: dobYmd(rider.dob),
    dobLocked: rider.dobLocked === true,
    profileComplete: isCustomerProfileComplete(rider),
    profileCompleted: isCustomerProfileComplete(rider),
    isStudentEligible: isRiderEligibleForStudentCoupon(rider),
    ...studentFields(rider),
  };
}

export async function getRiderProfile(riderId: string) {
  const [rider, cfg] = await Promise.all([Rider.findById(riderId).lean(), getAgeConfig()]);
  if (!rider) throw new AppError('NOT_FOUND', 'Rider not found', 404);
  return {
    ...publicRiderProfile(rider, cfg),
    ...(await getReferralState('CUSTOMER', riderId)),
    // True once this phone's one-time restore was used: a further deletion is permanent (the delete dialog says so).
    accountRestoreUsed: await isRestoreUsed(rider.phone),
  };
}

export async function updateRiderProfile(riderId: string, body: z.infer<typeof riderProfileSchema>) {
  const [rider, cfg] = await Promise.all([Rider.findById(riderId), getAgeConfig()]);
  if (!rider) throw new AppError('NOT_FOUND', 'Rider not found', 404);

  // Strict: a bad code rejects the whole update. Re-sending the saved code is a no-op.
  const referral = body.referralCode ? await checkReferralCode('CUSTOMER', riderId, body.referralCode) : null;

  const set: Record<string, unknown> = {};
  if (body.name !== undefined) set.name = body.name;
  if (body.gender !== undefined) {
    // Gender drives Prila Shakthi (women-only). Once set it can only be changed by Admin/Support, exactly like
    // a pilot's gender: otherwise anyone could declare "female" to book Shakthi rides. Re-sending the same
    // value is fine (the app re-submits Basic Details).
    const current = rider.gender && rider.gender !== 'unspecified' ? rider.gender : null;
    if (current && current !== body.gender) {
      throw new AppError('GENDER_LOCKED', 'Gender can only be updated via Support.', 403);
    }
    if (!current) set.gender = body.gender;
  }

  if (body.dob !== undefined) {
    const next = new Date(`${body.dob}T00:00:00.000Z`);
    const current = dobYmd(rider.dob);
    if (rider.dobLocked && current !== body.dob) {
      throw new AppError('DOB_LOCKED', 'Date of birth can only be updated via Support.', 400);
    }
    if (!rider.dobLocked) {
      const age = ageFromDob(next);
      if (age === null || age < 0 || age > 110) {
        throw new AppError('DOB_INVALID', 'Enter a valid date of birth.', 400);
      }
      if (age < cfg.minSignupAge) {
        throw new AppError(
          'UNDERAGE',
          `You must be ${cfg.minSignupAge} or older to create a Prila account.`,
          400,
        );
      }
      set.dob = next;
      set.dobLocked = true;
    }
  }

  // Atomic guard: a concurrent request can't overwrite a DOB that just got locked.
  const filter: Record<string, unknown> = { _id: riderId };
  if (set.dob) filter.dobLocked = { $ne: true };
  const updated = await Rider.findOneAndUpdate(filter, { $set: set }, { returnDocument: 'after' }).lean();
  if (!updated) throw new AppError('DOB_LOCKED', 'Date of birth can only be updated via Support.', 400);
  if (referral) await commitReferralCode('CUSTOMER', riderId, referral);
  return { ...publicRiderProfile(updated, cfg), ...(await getReferralState('CUSTOMER', riderId)) };
}

/** Admin-only DOB correction (genuine sign-up typos). Stays locked; audited. */
export async function adminCorrectRiderDob(actor: string, riderId: string, dobValue: string, reason: string) {
  const cfg = await getAgeConfig();
  const next = new Date(`${dobValue}T00:00:00.000Z`);
  const age = ageFromDob(next);
  if (age === null || age < 0 || age > 110) throw new AppError('DOB_INVALID', 'Enter a valid date of birth.', 400);
  if (age < cfg.minSignupAge) {
    throw new AppError('UNDERAGE', `Rider would be under the minimum age of ${cfg.minSignupAge}.`, 400);
  }
  const before = await Rider.findById(riderId).lean();
  if (!before) throw new AppError('NOT_FOUND', 'Rider not found', 404);
  const updated = await Rider.findByIdAndUpdate(
    riderId,
    { $set: { dob: next, dobLocked: true } },
    { returnDocument: 'after' },
  ).lean();
  await AdminAuditLog.create({
    actor,
    action: 'rider.dob_correct',
    key: 'rider',
    before: { dob: dobYmd(before.dob) },
    after: { dob: dobValue },
    meta: { riderId, reason },
  });
  return publicRiderProfile(updated!, cfg);
}

export const adminGenderSchema = z.object({
  gender: z.enum(['female', 'male', 'other']),
  reason: z.string().trim().min(3).max(200),
});

/** Admin/Support-only gender correction (gender is locked for riders once set). Audited. */
export async function adminSetRiderGender(actor: string, riderId: string, gender: 'female' | 'male' | 'other', reason: string) {
  const cfg = await getAgeConfig();
  if (!/^[a-f\d]{24}$/i.test(riderId)) throw new AppError('NOT_FOUND', 'Rider not found', 404);
  const before = await Rider.findById(riderId).lean();
  if (!before) throw new AppError('NOT_FOUND', 'Rider not found', 404);
  const updated = await Rider.findByIdAndUpdate(riderId, { $set: { gender } }, { returnDocument: 'after' }).lean();
  await AdminAuditLog.create({
    actor,
    action: 'rider.gender_set',
    key: 'rider',
    before: { gender: before.gender ?? null },
    after: { gender },
    meta: { riderId, reason },
  });
  return publicRiderProfile(updated!, cfg);
}

/** Admin list of riders (search by phone/name) with age-derived flags. Paginated, limit capped. */
export async function listRidersForAdmin(search: string | undefined, page: number, limit: number) {
  const cfg = await getAgeConfig();
  const filter: Record<string, unknown> = {};
  const q = search?.trim();
  if (q) {
    const safe = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    filter.$or = [{ phone: { $regex: safe } }, { name: { $regex: safe, $options: 'i' } }];
  }
  const [rows, total] = await Promise.all([
    Rider.find(filter as never)
      .sort({ createdAt: -1, _id: -1 }) // `_id` breaks ties, so no rider repeats or goes missing between pages
      .skip((page - 1) * limit)
      .limit(limit)
      .select('phone name gender dob dobLocked status createdAt studentStatus studentVerifiedUntil studentCollegeName')
      .maxTimeMS(HEAVY_QUERY_MAX_MS)
      .lean(),
    Rider.countDocuments(filter as never).maxTimeMS(HEAVY_QUERY_MAX_MS),
  ]);
  const counts = await rideCountsByRider(rows.map((r) => r._id));
  return {
    items: rows.map((r) => ({ ...publicRiderProfile(r, cfg), phone: r.phone, status: r.status, rideCount: counts.get(String(r._id)) ?? 0 })),
    page,
    limit,
    total,
  };
}
