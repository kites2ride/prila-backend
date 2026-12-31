import { Types } from 'mongoose';
import { AppError } from '../../lib/errors.js';
import { getCouponsEnabled, writeAudit } from '../app/service.js';
import { AdminAuditLog, City } from '../app/model.js';
import { Rider } from '../auth/model.js';
import { isRiderEligibleForStudentCoupon, istToday } from '../auth/age.js';
import { deviceReusedByRiderWithRide } from '../fraud/service.js';
import { Ride } from '../rides/model.js';
import { Coupon, CouponRedemption } from './model.js';
import { couponTermErrors } from './schemas.js';

/**
 * Admin-managed coupons.
 *
 * Money rules (see docs/DECISIONS.md "Coupons"):
 *  - The discount is applied to the quoted fare total; amounts are whole rupees (paise multiples of 100).
 *  - Prila absorbs the discount. The pilot is settled on the PRE-discount fare (ledger/service.ts).
 *  - usedCount counts reserved + redeemed uses. It is bumped atomically at booking and given back when the
 *    ride never happens (no pilot found / cancelled).
 */

type CouponDoc = {
  _id: Types.ObjectId;
  code: string;
  title: string;
  description?: string | null;
  isSystemDefault?: boolean | null;
  presetKey?: string | null;
  discountType: 'flat' | 'percentage';
  discountValue: number;
  maxDiscountPaise?: number | null;
  minFarePaise?: number | null;
  daysOfWeek?: number[] | null;
  requiresShakthi?: boolean | null;
  startsAt?: Date | null;
  expiresAt?: Date | null;
  maxTotalUses?: number | null;
  usedCount?: number | null;
  maxUsesPerUser?: number | null;
  maxUsesPerUserPerDay?: number | null;
  audience?: string | null;
  serviceTypes?: string[] | null;
  citySlugs?: string[] | null;
  paymentMethods?: string[] | null;
  isPublic?: boolean | null;
  isActive?: boolean | null;
  ownerRiderId?: Types.ObjectId | null;
};

const roundRupee = (paise: number) => Math.round(paise / 100) * 100;

export const normalizeCode = (code: string) => code.trim().toUpperCase();

/** Pure discount maths. Whole rupees, never above the cap or the fare. */
export function computeCouponDiscount(
  coupon: Pick<CouponDoc, 'discountType' | 'discountValue' | 'maxDiscountPaise'>,
  farePaise: number,
): number {
  let d = coupon.discountType === 'percentage' ? (farePaise * coupon.discountValue) / 100 : coupon.discountValue;
  d = roundRupee(d);
  if (coupon.maxDiscountPaise != null) d = Math.min(d, coupon.maxDiscountPaise);
  return Math.max(0, Math.min(d, farePaise));
}

/* ───────────── IST calendar ───────────── */

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

/** 0 = Sunday .. 6 = Saturday on the Asia/Kolkata calendar (never the server's own timezone). */
export function istWeekday(now: Date = new Date()): number {
  const short = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', weekday: 'short' }).format(now);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(short);
}

/** 00:00 IST of the current Asia/Kolkata calendar day, as a UTC instant. */
export function istDayStart(now: Date = new Date()): Date {
  const [y, m, d] = istToday(now);
  const p = (n: number) => String(n).padStart(2, '0');
  return new Date(`${y}-${p(m)}-${p(d)}T00:00:00.000+05:30`);
}

const dayAllowed = (c: Pick<CouponDoc, 'daysOfWeek'>, now: Date) =>
  !c.daysOfWeek || c.daysOfWeek.length === 0 || c.daysOfWeek.includes(istWeekday(now));

const daysLabel = (days: number[]) => [...days].sort().map((d) => `${WEEKDAY_NAMES[d]}s`).join(', ');

export type CouponStatus = 'active' | 'scheduled' | 'paused' | 'expired' | 'exhausted';

/** Computed, never stored: a coupon past `expiresAt` is expired even if `isActive` is still true. */
export function couponStatus(c: CouponDoc, now = new Date()): CouponStatus {
  if (c.expiresAt && c.expiresAt <= now) return 'expired';
  if (c.maxTotalUses != null && (c.usedCount ?? 0) >= c.maxTotalUses) return 'exhausted';
  if (!c.isActive) return 'paused';
  if (c.startsAt && c.startsAt > now) return 'scheduled';
  return 'active';
}

const fail = (code: string, message: string, details?: Record<string, unknown>): never => {
  throw new AppError(code, message, 400, details);
};

export async function assertCouponsEnabled() {
  if (!(await getCouponsEnabled())) {
    throw new AppError('COUPONS_DISABLED', 'Coupons are not available right now.', 403);
  }
}

async function citySlugFor(input: { cityId?: string; citySlug?: string }): Promise<string | undefined> {
  if (input.citySlug) return input.citySlug.trim().toLowerCase();
  if (input.cityId && Types.ObjectId.isValid(input.cityId)) {
    return (await City.findById(input.cityId).select('slug').lean())?.slug;
  }
  return undefined;
}

async function riderUses(couponId: Types.ObjectId, riderId: string) {
  return CouponRedemption.countDocuments({
    couponId,
    riderId: new Types.ObjectId(riderId),
    status: { $in: ['reserved', 'redeemed'] },
  });
}

/** Uses by this rider on the current IST calendar day (reserved + redeemed). */
async function riderUsesToday(couponId: Types.ObjectId, riderId: string, now: Date) {
  return CouponRedemption.countDocuments({
    couponId,
    riderId: new Types.ObjectId(riderId),
    status: { $in: ['reserved', 'redeemed'] },
    createdAt: { $gte: istDayStart(now) },
  });
}

type RiderFacts = { isNew: boolean; student: boolean; shakthi: boolean };

async function riderFacts(riderId: string): Promise<RiderFacts> {
  const [rider, completed] = await Promise.all([
    Rider.findById(riderId).select('studentStatus studentVerifiedUntil gender shakthiBlocked').lean(),
    Ride.exists({ riderId: new Types.ObjectId(riderId), status: { $in: ['completed', 'paid'] } }),
  ]);
  return {
    isNew: !completed,
    student: isRiderEligibleForStudentCoupon(rider),
    shakthi: rider?.gender === 'female' && rider.shakthiBlocked !== true,
  };
}

function audienceOk(c: CouponDoc, f: RiderFacts) {
  if (c.audience === 'new_users') return f.isNew;
  if (c.audience === 'students') return f.student;
  return true;
}

const inList = (list: string[] | null | undefined, v: string | undefined) =>
  !list || list.length === 0 || (v !== undefined && list.includes(v));

export type CouponEvaluation = {
  coupon: CouponDoc;
  discountPaise: number;
  finalFarePaise: number;
  originalFarePaise: number;
};

/**
 * Full server-side check of a typed code. Throws a specific, rider-friendly AppError on rejection.
 * Does not change anything: booking calls reserveCoupon() afterwards.
 */
export async function evaluateCoupon(input: {
  code: string;
  riderId: string;
  cityId?: string;
  citySlug?: string;
  serviceType: string;
  farePaise: number;
  paymentMethod: string;
  /** The quote / request is a Prila Shakthi ride. Required by coupons with requiresShakthi. */
  shakthiRequested?: boolean;
  now?: Date;
}): Promise<CouponEvaluation> {
  await assertCouponsEnabled();
  const now = input.now ?? new Date();
  const code = normalizeCode(input.code);
  const coupon = (await Coupon.findOne({ code }).lean()) as CouponDoc | null;
  if (!coupon || !coupon.isActive) return fail('COUPON_INVALID', 'This coupon code is not valid.');
  // Referral reward coupons are private to one rider; to anyone else the code simply does not exist.
  if (coupon.ownerRiderId && String(coupon.ownerRiderId) !== input.riderId) {
    return fail('COUPON_INVALID', 'This coupon code is not valid.');
  }
  if (coupon.startsAt && coupon.startsAt > now) return fail('COUPON_NOT_STARTED', 'This coupon is not active yet.');
  if (coupon.expiresAt && coupon.expiresAt <= now) return fail('COUPON_EXPIRED', 'This coupon has expired.');
  if (coupon.maxTotalUses != null && (coupon.usedCount ?? 0) >= coupon.maxTotalUses) {
    return fail('COUPON_EXHAUSTED', 'This coupon has been fully claimed.');
  }
  if (!dayAllowed(coupon, now)) {
    return fail('COUPON_NOT_TODAY', `This coupon is valid only on ${daysLabel(coupon.daysOfWeek ?? [])}.`);
  }
  const slug = await citySlugFor(input);
  if (!inList(coupon.citySlugs, slug)) return fail('COUPON_NOT_APPLICABLE', 'This coupon is not valid in your city.');
  if (!inList(coupon.serviceTypes, input.serviceType)) {
    return fail('COUPON_NOT_APPLICABLE', 'This coupon is not valid for this service.');
  }
  if (!inList(coupon.paymentMethods, input.paymentMethod)) {
    return fail('COUPON_NOT_APPLICABLE', 'This coupon is not valid for this payment method.');
  }
  if (input.farePaise < (coupon.minFarePaise ?? 0)) {
    const min = Math.round((coupon.minFarePaise ?? 0) / 100);
    return fail('COUPON_MIN_FARE', `Add ₹${min} or more to your fare to use this coupon.`, { minFarePaise: coupon.minFarePaise });
  }
  const facts = await riderFacts(input.riderId);
  if (coupon.requiresShakthi && !(input.shakthiRequested === true && facts.shakthi)) {
    return fail('COUPON_SHAKTHI_ONLY', 'This coupon is for Prila Shakthi rides. Choose Prila Shakthi to use it.');
  }
  if (!audienceOk(coupon, facts)) {
    return coupon.audience === 'students'
      ? fail('COUPON_AUDIENCE', 'This coupon is for verified students only.')
      : fail('COUPON_AUDIENCE', 'This coupon is for new users only.');
  }
  if (coupon.audience === 'new_users' && (await deviceReusedByRiderWithRide(input.riderId))) {
    return fail('COUPON_AUDIENCE', 'This offer is only valid on a new device.');
  }
  if (coupon.maxUsesPerUser != null && (await riderUses(coupon._id, input.riderId)) >= coupon.maxUsesPerUser) {
    return fail('COUPON_USER_LIMIT', 'You have already used this coupon.');
  }
  if (coupon.maxUsesPerUserPerDay != null && (await riderUsesToday(coupon._id, input.riderId, now)) >= coupon.maxUsesPerUserPerDay) {
    return fail('COUPON_DAILY_LIMIT', 'You have reached the daily limit for this coupon. Try again tomorrow.');
  }
  const discountPaise = computeCouponDiscount(coupon, input.farePaise);
  if (discountPaise <= 0) return fail('COUPON_INVALID', 'This coupon gives no discount on this fare.');
  return { coupon, discountPaise, finalFarePaise: input.farePaise - discountPaise, originalFarePaise: input.farePaise };
}

export async function validateForRider(
  riderId: string,
  body: {
    code: string;
    cityId?: string;
    citySlug?: string;
    serviceType: string;
    farePaise: number;
    paymentMethod: string;
    shakthiRequested?: boolean;
  },
) {
  const ev = await evaluateCoupon({ ...body, riderId });
  return {
    code: ev.coupon.code,
    title: ev.coupon.title,
    description: ev.coupon.description ?? '',
    discountPaise: ev.discountPaise,
    originalFarePaise: ev.originalFarePaise,
    finalFarePaise: ev.finalFarePaise,
  };
}

/** Public offers this rider can use right now. */
export async function listAvailable(
  riderId: string,
  q: { cityId?: string; citySlug?: string; serviceType?: string; paymentMethod?: string; farePaise?: number },
) {
  await assertCouponsEnabled();
  const now = new Date();
  const slug = await citySlugFor(q);
  const live = {
    isActive: true,
    $and: [
      { $or: [{ startsAt: null }, { startsAt: { $exists: false } }, { startsAt: { $lte: now } }] },
      { $or: [{ expiresAt: null }, { expiresAt: { $exists: false } }, { expiresAt: { $gt: now } }] },
    ],
  };
  // Private coupons issued to THIS rider (e.g. referral rewards) come first; queried separately so the public
  // `.limit(100)` can never push them out. Matching is strictly on this rider's id, never another rider's.
  const owned = (await Coupon.find({ ...live, ownerRiderId: new Types.ObjectId(riderId) })
    .sort({ createdAt: -1 })
    .limit(50)
    .lean()) as CouponDoc[];
  const publicRows = (await Coupon.find({ ...live, isPublic: true, ownerRiderId: null })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean()) as CouponDoc[];
  const ownedIds = new Set(owned.map((c) => String(c._id)));
  const rows = [...owned, ...publicRows];

  const facts = await riderFacts(riderId);
  const mine = await CouponRedemption.aggregate<{ _id: Types.ObjectId; n: number }>([
    { $match: { riderId: new Types.ObjectId(riderId), status: { $in: ['reserved', 'redeemed'] } } },
    { $group: { _id: '$couponId', n: { $sum: 1 } } },
  ]);
  const used = new Map(mine.map((m) => [String(m._id), m.n]));
  const today = await CouponRedemption.aggregate<{ _id: Types.ObjectId; n: number }>([
    {
      $match: {
        riderId: new Types.ObjectId(riderId),
        status: { $in: ['reserved', 'redeemed'] },
        createdAt: { $gte: istDayStart(now) },
      },
    },
    { $group: { _id: '$couponId', n: { $sum: 1 } } },
  ]);
  const usedToday = new Map(today.map((m) => [String(m._id), m.n]));

  const items = rows
    .filter((c) => c.maxTotalUses == null || (c.usedCount ?? 0) < c.maxTotalUses)
    .filter((c) => c.maxUsesPerUser == null || (used.get(String(c._id)) ?? 0) < c.maxUsesPerUser)
    .filter((c) => c.maxUsesPerUserPerDay == null || (usedToday.get(String(c._id)) ?? 0) < c.maxUsesPerUserPerDay)
    .filter((c) => dayAllowed(c, now))
    .filter((c) => !c.requiresShakthi || facts.shakthi)
    .filter((c) => inList(c.citySlugs, slug) || !slug && !q.cityId)
    .filter((c) => !q.serviceType || inList(c.serviceTypes, q.serviceType))
    .filter((c) => !q.paymentMethod || inList(c.paymentMethods, q.paymentMethod))
    .filter((c) => audienceOk(c, facts))
    .map((c) => ({
      code: c.code,
      title: c.title,
      description: c.description ?? '',
      isPrivate: ownedIds.has(String(c._id)),
      discountType: c.discountType,
      discountValue: c.discountValue,
      maxDiscountPaise: c.maxDiscountPaise ?? null,
      minFarePaise: c.minFarePaise ?? 0,
      expiresAt: c.expiresAt ?? null,
      daysOfWeek: c.daysOfWeek ?? [],
      requiresShakthi: c.requiresShakthi === true,
      audience: c.audience ?? 'all',
      serviceTypes: c.serviceTypes ?? [],
      citySlugs: c.citySlugs ?? [],
      paymentMethods: c.paymentMethods ?? [],
      // Uses this rider still has (null = no such limit). Never negative; the list is already filtered to > 0.
      remainingUserUses:
        c.maxUsesPerUser == null ? null : Math.max(0, c.maxUsesPerUser - (used.get(String(c._id)) ?? 0)),
      remainingTodayUses:
        c.maxUsesPerUserPerDay == null
          ? null
          : Math.max(0, c.maxUsesPerUserPerDay - (usedToday.get(String(c._id)) ?? 0)),
      applicable: q.farePaise == null || q.farePaise >= (c.minFarePaise ?? 0),
      ...(q.farePaise != null ? { discountPaise: computeCouponDiscount(c, q.farePaise) } : {}),
    }));
  return { items };
}

/* ───────────── ride lifecycle: reserve → redeem | release ───────────── */

/**
 * Atomically takes one use of the coupon (usedCount < maxTotalUses guard) and records a `reserved` redemption
 * for the ride. Throws (and leaves nothing behind) when the last use was taken by someone else meanwhile.
 */
export async function reserveCoupon(ev: CouponEvaluation, ctx: { riderId: string; rideId: Types.ObjectId }) {
  const c = ev.coupon;
  const guard: Record<string, unknown> = { _id: c._id, isActive: true };
  if (c.maxTotalUses != null) guard.usedCount = { $lt: c.maxTotalUses };
  const taken = await Coupon.findOneAndUpdate(guard, { $inc: { usedCount: 1 } }, { returnDocument: 'after' }).lean();
  if (!taken) return fail('COUPON_EXHAUSTED', 'This coupon has just been fully claimed.');
  try {
    await CouponRedemption.create({
      couponId: c._id,
      code: c.code,
      riderId: new Types.ObjectId(ctx.riderId),
      rideId: ctx.rideId,
      discountPaise: ev.discountPaise,
      status: 'reserved',
    });
  } catch (err) {
    await Coupon.updateOne({ _id: c._id, usedCount: { $gt: 0 } }, { $inc: { usedCount: -1 } });
    throw err;
  }
  // Two parallel bookings by the same rider can both pass the per-user check: re-count now that ours is in.
  if (c.maxUsesPerUser != null && (await riderUses(c._id, ctx.riderId)) > c.maxUsesPerUser) {
    await releaseCouponForRide(ctx.rideId);
    return fail('COUPON_USER_LIMIT', 'You have already used this coupon.');
  }
  if (c.maxUsesPerUserPerDay != null && (await riderUsesToday(c._id, ctx.riderId, new Date())) > c.maxUsesPerUserPerDay) {
    await releaseCouponForRide(ctx.rideId);
    return fail('COUPON_DAILY_LIMIT', 'You have reached the daily limit for this coupon. Try again tomorrow.');
  }
}

/** The ride never happened: give the use back. Idempotent; a redeemed coupon is never released. */
export async function releaseCouponForRide(rideId: Types.ObjectId | string): Promise<boolean> {
  const red = await CouponRedemption.findOneAndUpdate(
    { rideId: new Types.ObjectId(String(rideId)), status: 'reserved' },
    { $set: { status: 'released' } },
  );
  if (!red) return false;
  await Coupon.updateOne({ _id: red.couponId, usedCount: { $gt: 0 } }, { $inc: { usedCount: -1 } });
  return true;
}

/** The ride completed: the use is final. Idempotent. */
export async function redeemCouponForRide(rideId: Types.ObjectId | string): Promise<void> {
  await CouponRedemption.updateOne(
    { rideId: new Types.ObjectId(String(rideId)), status: 'reserved' },
    { $set: { status: 'redeemed' } },
  );
}

/**
 * A "no pilot found" ride is re-opened (rider raised the fare): take the use back if it is still available.
 * Returns false when it is not (coupon exhausted / paused / expired / limit reached): the caller then removes the
 * discount from the ride so the rider is never booked at a price the coupon no longer covers.
 */
export async function reacquireCouponForRide(rideId: Types.ObjectId | string): Promise<boolean> {
  const rid = new Types.ObjectId(String(rideId));
  const red = await CouponRedemption.findOne({ rideId: rid });
  if (!red) return true; // no coupon on this ride
  if (red.status !== 'released') return true; // still held
  const now = new Date();
  const c = (await Coupon.findById(red.couponId).lean()) as CouponDoc | null;
  if (!c || !c.isActive || (c.expiresAt && c.expiresAt <= now)) return false;
  const guard: Record<string, unknown> = { _id: c._id };
  if (c.maxTotalUses != null) guard.usedCount = { $lt: c.maxTotalUses };
  if (!(await Coupon.findOneAndUpdate(guard, { $inc: { usedCount: 1 } }))) return false;
  const flipped = await CouponRedemption.findOneAndUpdate({ rideId: rid, status: 'released' }, { $set: { status: 'reserved' } });
  if (!flipped) {
    await Coupon.updateOne({ _id: c._id, usedCount: { $gt: 0 } }, { $inc: { usedCount: -1 } });
    return true;
  }
  if (c.maxUsesPerUser != null && (await riderUses(c._id, String(red.riderId))) > c.maxUsesPerUser) {
    await releaseCouponForRide(rid);
    return false;
  }
  return true;
}

/* ───────────── admin ───────────── */

export type CouponInput = {
  code: string;
  title: string;
  description?: string;
  discountType: 'flat' | 'percentage';
  discountValue: number;
  maxDiscountPaise?: number | null;
  minFarePaise?: number;
  daysOfWeek?: number[];
  requiresShakthi?: boolean;
  startsAt?: Date | null;
  expiresAt?: Date | null;
  maxTotalUses?: number | null;
  maxUsesPerUser?: number | null;
  maxUsesPerUserPerDay?: number | null;
  audience?: 'all' | 'new_users' | 'students';
  serviceTypes?: string[];
  citySlugs?: string[];
  paymentMethods?: string[];
  isPublic?: boolean;
  isActive?: boolean;
};

const view = (c: CouponDoc & { createdAt?: Date; updatedAt?: Date }, redeemed?: { n: number; paise: number }) => ({
  id: String(c._id),
  code: c.code,
  title: c.title,
  description: c.description ?? '',
  isSystemDefault: c.isSystemDefault === true,
  presetKey: c.presetKey ?? null,
  discountType: c.discountType,
  discountValue: c.discountValue,
  maxDiscountPaise: c.maxDiscountPaise ?? null,
  minFarePaise: c.minFarePaise ?? 0,
  daysOfWeek: c.daysOfWeek ?? [],
  requiresShakthi: c.requiresShakthi === true,
  startsAt: c.startsAt ?? null,
  expiresAt: c.expiresAt ?? null,
  maxTotalUses: c.maxTotalUses ?? null,
  usedCount: c.usedCount ?? 0,
  maxUsesPerUser: c.maxUsesPerUser ?? null,
  maxUsesPerUserPerDay: c.maxUsesPerUserPerDay ?? null,
  audience: c.audience ?? 'all',
  serviceTypes: c.serviceTypes ?? [],
  citySlugs: c.citySlugs ?? [],
  paymentMethods: c.paymentMethods ?? [],
  isPublic: c.isPublic !== false,
  isActive: c.isActive === true,
  status: couponStatus(c),
  redeemedCount: redeemed?.n ?? 0,
  discountBurnPaise: redeemed?.paise ?? 0,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});

const isDup = (e: unknown) => !!e && typeof e === 'object' && (e as { code?: number }).code === 11000;

export async function adminList() {
  const [rows, agg] = await Promise.all([
    Coupon.find({ ownerRiderId: null }).sort({ isSystemDefault: -1, createdAt: -1 }).limit(500).lean() as unknown as Promise<CouponDoc[]>,
    CouponRedemption.aggregate<{ _id: Types.ObjectId; n: number; paise: number }>([
      { $match: { status: 'redeemed' } },
      { $group: { _id: '$couponId', n: { $sum: 1 }, paise: { $sum: '$discountPaise' } } },
    ]),
  ]);
  const byCoupon = new Map(agg.map((a) => [String(a._id), { n: a.n, paise: a.paise }]));
  const items = rows.map((r) => view(r, byCoupon.get(String(r._id))));
  return {
    items,
    stats: {
      activeCoupons: items.filter((i) => i.status === 'active').length,
      totalRedemptions: agg.reduce((t, a) => t + a.n, 0),
      totalDiscountPaise: agg.reduce((t, a) => t + a.paise, 0),
      /** Everything that cannot be applied right now: paused, expired or exhausted. */
      expiredOrInactive: items.filter((i) => i.status === 'paused' || i.status === 'expired' || i.status === 'exhausted').length,
    },
  };
}

export async function adminCreate(actor: string, input: CouponInput) {
  try {
    // maxUsesPerUser may be null (= unlimited), which the inferred model type does not allow.
    const doc = (await Coupon.create(
      { ...input, code: normalizeCode(input.code), usedCount: 0, isSystemDefault: false, presetKey: null } as never,
    )) as unknown as { toObject(): CouponDoc };
    const created = doc.toObject();
    const out = view(created);
    await AdminAuditLog.create({
      actor,
      action: 'coupon.create',
      key: `coupon:${out.code}`,
      before: null,
      after: created,
      meta: { id: out.id, code: out.code },
    });
    return out;
  } catch (e) {
    if (isDup(e)) throw new AppError('COUPON_CODE_EXISTS', 'A coupon with this code already exists.', 409);
    throw e;
  }
}

/** What defines a system default's rule. Admins tune its limits, not what it is. */
const DEFAULT_LOCKED_FIELDS = ['discountType', 'discountValue', 'daysOfWeek', 'requiresShakthi', 'audience'] as const;

/**
 * PATCH: checks the merged coupon against the limits, but only the terms this edit changes. A coupon saved above a limit
 * before the limits existed can still be renamed or lowered (the panel re-sends every field), never raised.
 */
function assertCouponTerms(before: CouponInput, next: CouponInput): void {
  const typeChanged = next.discountType !== before.discountType;
  const checked = {
    discountValue: typeChanged || next.discountValue !== before.discountValue,
    // Also when the discount itself goes up: it must not grow under an old, too high cap.
    maxDiscountPaise:
      typeChanged || next.discountValue > before.discountValue || (next.maxDiscountPaise ?? null) !== (before.maxDiscountPaise ?? null),
    minFarePaise: (next.minFarePaise ?? 0) !== (before.minFarePaise ?? 0),
  };
  const errors = couponTermErrors(next).filter((e) => checked[e.path]);
  if (errors.length) throw new AppError('VALIDATION_ERROR', 'Invalid request', 400, errors);
}

export async function adminUpdate(actor: string, id: string, input: Partial<CouponInput>) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'Coupon not found', 404);
  const before = await Coupon.findById(id).lean();
  if (!before) throw new AppError('NOT_FOUND', 'Coupon not found', 404);
  if (before.isSystemDefault) {
    for (const k of DEFAULT_LOCKED_FIELDS) {
      if (input[k] !== undefined && JSON.stringify(input[k]) !== JSON.stringify(before[k] ?? (k === 'daysOfWeek' ? [] : undefined))) {
        throw new AppError('COUPON_DEFAULT_LOCKED', `${before.code} is a default coupon: its discount rule cannot be changed, only its limits.`, 400);
      }
    }
  }
  const next = { ...before, ...input } as unknown as CouponInput;
  // Merged result must still be a valid coupon (the route validates the patch alone).
  assertCouponTerms(before as unknown as CouponInput, next);
  if (next.discountType === 'percentage' && !next.maxDiscountPaise) {
    throw new AppError('VALIDATION_ERROR', 'Percentage coupons need a maximum discount', 400);
  }
  if (next.startsAt && next.expiresAt && next.expiresAt <= next.startsAt) {
    throw new AppError('VALIDATION_ERROR', 'Expiry must be after the start', 400);
  }
  if (input.maxTotalUses != null && input.maxTotalUses < (before.usedCount ?? 0)) {
    throw new AppError('VALIDATION_ERROR', `Already used ${before.usedCount} times; the limit cannot be lower`, 400);
  }
  const { code: _ignored, ...rest } = input; // the code never changes once created
  const set: Record<string, unknown> = {};
  const unset: Record<string, 1> = {};
  for (const [k, v] of Object.entries(rest)) {
    if (v === null || v === undefined) unset[k] = 1;
    else set[k] = v;
  }
  const doc = await Coupon.findByIdAndUpdate(
    id,
    { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    { returnDocument: 'after', runValidators: true },
  ).lean();
  const out = view(doc as unknown as CouponDoc);
  const was = view(before as unknown as CouponDoc) as Record<string, unknown>;
  const changed = Object.keys(rest).filter((k) => JSON.stringify(was[k]) !== JSON.stringify((out as Record<string, unknown>)[k]));
  const pick = (from: Record<string, unknown>) => Object.fromEntries(changed.map((k) => [k, from[k]]));
  await AdminAuditLog.create({
    actor,
    action: 'coupon.update',
    key: `coupon:${before.code}`,
    before: pick(was),
    after: pick(out),
    meta: { id, code: before.code, changed },
  });
  return out;
}

/** Pause only. Switching a coupon ON again always goes through adminReactivate (typed confirmation). */
export async function adminToggle(actor: string, id: string, isActive?: boolean) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'Coupon not found', 404);
  const cur = await Coupon.findById(id).lean();
  if (!cur) throw new AppError('NOT_FOUND', 'Coupon not found', 404);
  const next = isActive ?? !cur.isActive;
  if (next && !cur.isActive) {
    throw new AppError('COUPON_REACTIVATE_REQUIRED', 'Use "Reactivate" and type CONFIRM to switch this coupon on.', 400);
  }
  if (next === !!cur.isActive) return view(cur as unknown as CouponDoc);
  const doc = await Coupon.findByIdAndUpdate(id, { $set: { isActive: false } }, { returnDocument: 'after' }).lean();
  await writeAudit(actor, 'coupon.pause', { id, code: cur.code });
  return view(doc as unknown as CouponDoc);
}

/**
 * Switch an inactive / paused / expired / exhausted coupon back on. Needs the typed word CONFIRM.
 * Expired custom coupons need a new future end date; exhausted ones need a new total-uses limit (null = unlimited).
 */
export async function adminReactivate(
  actor: string,
  id: string,
  body: { confirmText: string; expiresAt?: Date | null; maxTotalUses?: number | null },
) {
  if (body.confirmText.trim().toUpperCase() !== 'CONFIRM') {
    throw new AppError('CONFIRM_REQUIRED', 'Type CONFIRM to reactivate this coupon.', 400);
  }
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'Coupon not found', 404);
  const cur = (await Coupon.findById(id).lean()) as CouponDoc | null;
  if (!cur) throw new AppError('NOT_FOUND', 'Coupon not found', 404);
  const now = new Date();
  const before = couponStatus(cur, now);
  if (before === 'active' || before === 'scheduled') {
    throw new AppError('COUPON_ALREADY_ACTIVE', 'This coupon is already on.', 409);
  }

  const set: Record<string, unknown> = { isActive: true };
  const unset: Record<string, 1> = {};
  const expired = !!cur.expiresAt && cur.expiresAt <= now;
  if (body.expiresAt) {
    if (body.expiresAt <= now) throw new AppError('COUPON_EXPIRY_PAST', 'The new end date must be in the future.', 400);
    if (cur.startsAt && body.expiresAt <= cur.startsAt) {
      throw new AppError('COUPON_EXPIRY_PAST', 'The new end date must be after the start.', 400);
    }
    set.expiresAt = body.expiresAt;
  } else if (expired) {
    // Evergreen defaults simply go back to "never expires"; every other coupon needs a new end date.
    if (!cur.isSystemDefault) {
      throw new AppError('COUPON_NEW_EXPIRY_REQUIRED', 'This coupon has expired. Pick a new end date in the future.', 400);
    }
    unset.expiresAt = 1;
  }

  const used = cur.usedCount ?? 0;
  const exhausted = cur.maxTotalUses != null && used >= cur.maxTotalUses;
  if (body.maxTotalUses !== undefined) {
    if (body.maxTotalUses === null) unset.maxTotalUses = 1;
    else if (body.maxTotalUses <= used) {
      throw new AppError('COUPON_NEW_LIMIT_INVALID', `Already used ${used} times; the new limit must be higher.`, 400);
    } else set.maxTotalUses = body.maxTotalUses;
  } else if (exhausted) {
    throw new AppError('COUPON_NEW_LIMIT_REQUIRED', 'All uses are taken. Set a higher total-uses limit, or leave it blank for unlimited.', 400);
  }

  const doc = await Coupon.findByIdAndUpdate(
    id,
    { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    { returnDocument: 'after' },
  ).lean();
  await writeAudit(actor, 'coupon.reactivate', {
    id,
    code: cur.code,
    previousStatus: before,
    ...(set.expiresAt ? { expiresAt: set.expiresAt } : {}),
    ...(set.maxTotalUses ? { maxTotalUses: set.maxTotalUses } : unset.maxTotalUses ? { maxTotalUses: null } : {}),
  });
  return view(doc as unknown as CouponDoc);
}

/* ───────────── system default coupons ───────────── */

const DEFAULT_COUPONS = [
  {
    presetKey: 'shakthi_wednesday',
    code: 'SHAKTHI50',
    title: 'Prila Shakthi Wednesday',
    description: '50% off Prila Shakthi rides every Wednesday, up to the cap.',
    discountType: 'percentage',
    discountValue: 50,
    maxDiscountPaise: 5000,
    daysOfWeek: [3],
    requiresShakthi: true,
    audience: 'all',
    maxUsesPerUser: null,
    maxUsesPerUserPerDay: 2,
  },
  {
    presetKey: 'student_daily',
    code: 'STUDENT10',
    title: 'Verified Student Daily',
    description: '10% off every ride for verified students, up to the cap.',
    discountType: 'percentage',
    discountValue: 10,
    maxDiscountPaise: 2500,
    daysOfWeek: [],
    requiresShakthi: false,
    audience: 'students',
    maxUsesPerUser: null,
    maxUsesPerUserPerDay: 4,
  },
] as const;

/**
 * Inserts the two recurring defaults when missing. Insert-only ($setOnInsert): a restart never overwrites
 * what an admin edited, nor switches a default on or off. Both start OFF, evergreen and public.
 */
export async function ensureDefaultCoupons(log?: { warn: (o: unknown, m?: string) => void }) {
  for (const d of DEFAULT_COUPONS) {
    try {
      await Coupon.updateOne(
        { presetKey: d.presetKey },
        {
          $setOnInsert: {
            ...d,
            daysOfWeek: [...d.daysOfWeek],
            minFarePaise: 0,
            serviceTypes: [],
            citySlugs: [],
            paymentMethods: [],
            usedCount: 0,
            isPublic: true,
            isSystemDefault: true,
            isActive: false,
          },
        },
        { upsert: true },
      );
    } catch (e) {
      // Another instance inserted it first, or a custom coupon already owns the code: never crash the boot.
      if (!isDup(e)) throw e;
      log?.warn({ code: d.code }, 'default coupon not seeded: code already in use');
    }
  }
}

export async function adminRedemptions(id: string, page: number, limit: number) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'Coupon not found', 404);
  const couponId = new Types.ObjectId(id);
  const [rows, total] = await Promise.all([
    CouponRedemption.find({ couponId })
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    CouponRedemption.countDocuments({ couponId }),
  ]);
  const riders = await Rider.find({ _id: { $in: rows.map((r) => r.riderId) } })
    .select('name phone')
    .lean();
  const byId = new Map(riders.map((r) => [String(r._id), r]));
  return {
    total,
    page,
    limit,
    items: rows.map((r) => ({
      id: String(r._id),
      code: r.code,
      rideId: String(r.rideId),
      riderId: String(r.riderId),
      riderName: byId.get(String(r.riderId))?.name ?? null,
      riderPhone: byId.get(String(r.riderId))?.phone ?? null,
      discountPaise: r.discountPaise,
      status: r.status,
      createdAt: r.createdAt,
    })),
  };
}
