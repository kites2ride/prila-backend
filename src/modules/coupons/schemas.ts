import { z } from 'zod';

const rupees = (v: number) => v % 100 === 0;

/** Ceilings that catch a rupees-vs-paise or extra-zero typo before it costs money. Seeded coupons use at most ₹50. */
export const COUPON_PERCENT_MAX = 100;
export const COUPON_FLAT_MAX_PAISE = 50_000; // ₹500 off
export const COUPON_MAX_DISCOUNT_MAX_PAISE = 50_000; // ₹500 cap on a percentage coupon
export const COUPON_MIN_FARE_MAX_PAISE = 500_000; // ₹5,000

export const validateCouponSchema = z.object({
  code: z.string().trim().min(1).max(32),
  cityId: z.string().optional(),
  citySlug: z.string().trim().max(60).optional(),
  serviceType: z.enum(['bike', 'auto', 'parcel', 'logistics']),
  farePaise: z.number().int().min(0).max(10_000_000),
  paymentMethod: z.enum(['cash', 'upi']).default('cash'),
  /** The quote is a Prila Shakthi ride (needed by Shakthi-only coupons). */
  shakthiRequested: z.boolean().optional(),
});

export const availableCouponsSchema = z.object({
  cityId: z.string().optional(),
  citySlug: z.string().trim().max(60).optional(),
  serviceType: z.enum(['bike', 'auto', 'parcel', 'logistics']).optional(),
  paymentMethod: z.enum(['cash', 'upi']).optional(),
  farePaise: z.coerce.number().int().min(0).max(10_000_000).optional(),
});

const code = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase())
  .pipe(z.string()
  .min(3)
  .max(24)
  .regex(/^[A-Z0-9_-]+$/, 'Use capital letters, digits, - or _ (no spaces)'));

const list = z.array(z.string().trim().min(1).max(60)).max(20);

/** Field rules without defaults: PATCH must only touch the fields it names (zod's .partial() keeps defaults). */
const shape = {
  code,
  title: z.string().trim().min(1).max(60),
  description: z.string().trim().max(200),
  discountType: z.enum(['flat', 'percentage']),
  discountValue: z.number().int().min(1),
  maxDiscountPaise: z.number().int().min(100).nullable().optional(),
  minFarePaise: z.number().int().min(0),
  /** 0 = Sunday .. 6 = Saturday (Asia/Kolkata). Empty = every day. */
  daysOfWeek: z.array(z.number().int().min(0).max(6)).max(7).transform((d) => [...new Set(d)].sort()),
  requiresShakthi: z.boolean(),
  startsAt: z.coerce.date().nullable().optional(),
  expiresAt: z.coerce.date().nullable().optional(),
  maxTotalUses: z.number().int().min(1).nullable().optional(),
  /** null = unlimited per rider. */
  maxUsesPerUser: z.number().int().min(1).max(100).nullable(),
  maxUsesPerUserPerDay: z.number().int().min(1).max(100).nullable().optional(),
  audience: z.enum(['all', 'new_users', 'students']),
  serviceTypes: z.array(z.enum(['bike', 'auto', 'parcel', 'logistics'])),
  citySlugs: list,
  paymentMethods: z.array(z.enum(['cash', 'upi'])),
  isPublic: z.boolean(),
  isActive: z.boolean(),
};

const base = z.object({
  ...shape,
  description: shape.description.default(''),
  minFarePaise: shape.minFarePaise.default(0),
  daysOfWeek: shape.daysOfWeek.default([]),
  requiresShakthi: shape.requiresShakthi.default(false),
  maxUsesPerUser: shape.maxUsesPerUser.default(1),
  audience: shape.audience.default('all'),
  serviceTypes: shape.serviceTypes.default([]),
  citySlugs: shape.citySlugs.default([]),
  paymentMethods: shape.paymentMethods.default([]),
  isPublic: shape.isPublic.default(true),
  isActive: shape.isActive.default(true),
});

type Rules = {
  discountType?: 'flat' | 'percentage';
  discountValue?: number;
  maxDiscountPaise?: number | null;
  minFarePaise?: number;
  startsAt?: Date | null;
  expiresAt?: Date | null;
};

const inr = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN')}`;

/**
 * Limits on a complete set of terms. Create runs it here; PATCH runs it in the service on the MERGED coupon, because
 * discountType and discountValue can arrive in separate requests.
 */
export function couponTermErrors(v: Rules): Array<{ path: 'discountValue' | 'maxDiscountPaise' | 'minFarePaise'; message: string }> {
  const out: ReturnType<typeof couponTermErrors> = [];
  if (v.discountType === 'percentage' && v.discountValue !== undefined && v.discountValue > COUPON_PERCENT_MAX) {
    out.push({ path: 'discountValue', message: `Percentage must be 1-${COUPON_PERCENT_MAX}` });
  }
  if (v.discountType === 'flat' && v.discountValue !== undefined) {
    if (!rupees(v.discountValue)) out.push({ path: 'discountValue', message: 'Flat discount must be whole rupees' });
    if (v.discountValue > COUPON_FLAT_MAX_PAISE) {
      out.push({ path: 'discountValue', message: `Flat discount can be at most ${inr(COUPON_FLAT_MAX_PAISE)}` });
    }
  }
  if (v.maxDiscountPaise != null && v.maxDiscountPaise > COUPON_MAX_DISCOUNT_MAX_PAISE) {
    out.push({ path: 'maxDiscountPaise', message: `Maximum discount can be at most ${inr(COUPON_MAX_DISCOUNT_MAX_PAISE)}` });
  }
  if (v.minFarePaise != null && v.minFarePaise > COUPON_MIN_FARE_MAX_PAISE) {
    out.push({ path: 'minFarePaise', message: `Minimum fare can be at most ${inr(COUPON_MIN_FARE_MAX_PAISE)}` });
  }
  return out;
}

function rules(v: Rules, ctx: z.RefinementCtx, partial: boolean) {
  const add = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  if (!partial) {
    for (const e of couponTermErrors(v)) add(e.path, e.message);
    if (v.discountType === 'percentage' && !v.maxDiscountPaise) add('maxDiscountPaise', 'Percentage coupons need a maximum discount');
  }
  if (v.maxDiscountPaise != null && !rupees(v.maxDiscountPaise)) add('maxDiscountPaise', 'Maximum discount must be whole rupees');
  if (v.minFarePaise !== undefined && !rupees(v.minFarePaise)) add('minFarePaise', 'Minimum fare must be whole rupees');
  if (v.startsAt && v.expiresAt && v.expiresAt <= v.startsAt) add('expiresAt', 'Expiry must be after the start');
}

export const couponCreateSchema = base.superRefine((v, ctx) => rules(v, ctx, false));

/** PATCH: any subset of the fields (the code is fixed once created). The merged result is re-checked in the service. */
export const couponPatchSchema = z
  .object(shape)
  // Switching a coupon on is only possible through POST /reactivate (typed confirmation).
  .omit({ code: true, isActive: true })
  .partial()
  .superRefine((v, ctx) => rules(v, ctx, true));

export const couponToggleSchema = z.object({ isActive: z.boolean().optional() }).default({});

export const couponReactivateSchema = z.object({
  confirmText: z.string().max(20),
  /** Required (future) for an expired custom coupon. */
  expiresAt: z.coerce.date().nullable().optional(),
  /** Required for an exhausted coupon; null = unlimited. */
  maxTotalUses: z.number().int().min(1).nullable().optional(),
});
