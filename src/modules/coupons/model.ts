import { Schema, model } from 'mongoose';

const couponRuleSchema = new Schema(
  {
    code: { type: String, required: true, unique: true, uppercase: true },
    title: { type: String, required: true },
    /** first_ride | ride_milestone | student_first | manual */
    kind: {
      type: String,
      enum: ['first_ride', 'ride_milestone', 'student_first', 'manual'],
      required: true,
    },
    enabled: { type: Boolean, default: false },
    /** percentage basis points (1500=15%) or fixed paise */
    discountMode: { type: String, enum: ['percentage', 'fixed'], default: 'fixed' },
    discountValue: { type: Number, required: true },
    maxDiscountPaise: { type: Number },
    minFarePaise: { type: Number, default: 0 },
    milestoneRideCount: { type: Number }, // e.g. 5
    serviceTypes: [{ type: String }],
    cityIds: [{ type: Schema.Types.ObjectId }],
    startsAt: { type: Date },
    endsAt: { type: Date },
    perUserLimit: { type: Number, default: 1 },
  },
  { timestamps: true },
);

/** Legacy estimate-time redemptions (CouponRule). Separate from the admin-managed `CouponRedemption` below. */
const legacyCouponRedemptionSchema = new Schema(
  {
    couponCode: { type: String, required: true, index: true },
    riderId: { type: Schema.Types.ObjectId, ref: 'Rider', required: true, index: true },
    rideId: { type: Schema.Types.ObjectId, ref: 'Ride' },
    discountPaise: { type: Number, required: true },
  },
  { timestamps: true },
);

legacyCouponRedemptionSchema.index({ couponCode: 1, riderId: 1 });
/** A ride redeems a legacy coupon at most once (retries / races cannot double-insert). */
legacyCouponRedemptionSchema.index({ riderId: 1, couponCode: 1, rideId: 1 }, { unique: true, sparse: true });

export const CouponRule = model('CouponRule', couponRuleSchema);
export const LegacyCouponRedemption = model(
  'LegacyCouponRedemption',
  legacyCouponRedemptionSchema,
  'legacycouponredemptions',
);

/* ───────────── Admin-managed coupons (Growth → Coupons) ───────────── */

export const COUPON_DISCOUNT_TYPES = ['flat', 'percentage'] as const;
export const COUPON_AUDIENCES = ['all', 'new_users', 'students'] as const;
export const REDEMPTION_STATUSES = ['reserved', 'redeemed', 'released'] as const;
export const COUPON_PRESET_KEYS = ['shakthi_wednesday', 'student_daily'] as const;

const couponSchema = new Schema(
  {
    code: { type: String, required: true, unique: true, uppercase: true, trim: true },
    title: { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },
    /** Seeded recurring coupons (SHAKTHI50, STUDENT10): never deleted, never re-seeded over admin edits. */
    isSystemDefault: { type: Boolean, default: false },
    presetKey: { type: String, enum: [...COUPON_PRESET_KEYS, null], default: null },
    discountType: { type: String, enum: COUPON_DISCOUNT_TYPES, required: true },
    /** flat: paise off (whole rupees). percentage: whole percent, 1-100. */
    discountValue: { type: Number, required: true, min: 1 },
    /** Cap on the discount (paise). Required for percentage coupons. */
    maxDiscountPaise: { type: Number, min: 0 },
    minFarePaise: { type: Number, default: 0, min: 0 },
    /** 0 = Sunday .. 6 = Saturday, evaluated on the Asia/Kolkata calendar day. Empty = every day. */
    daysOfWeek: { type: [Number], default: [] },
    /** Only for rides booked as Prila Shakthi (women riders). */
    requiresShakthi: { type: Boolean, default: false },
    startsAt: { type: Date },
    /** Absent = evergreen (never expires). A past value auto-disables the coupon; the row is never deleted. */
    expiresAt: { type: Date },
    /** Absent = unlimited. */
    maxTotalUses: { type: Number, min: 1 },
    /** Reserved + redeemed uses. Bumped atomically at booking, given back on release. */
    usedCount: { type: Number, default: 0, min: 0 },
    /** Absent / null = unlimited per rider. */
    maxUsesPerUser: { type: Number, default: 1, min: 1 },
    /** Per rider per IST calendar day. Absent / null = no daily cap. */
    maxUsesPerUserPerDay: { type: Number, min: 1 },
    audience: { type: String, enum: COUPON_AUDIENCES, default: 'all' },
    /** Empty array = all. */
    serviceTypes: { type: [String], default: [] },
    citySlugs: { type: [String], default: [] },
    paymentMethods: { type: [String], default: [] },
    /** Public coupons show in the app's offers list; private ones work only when the code is typed. */
    isPublic: { type: Boolean, default: true },
    isActive: { type: Boolean, default: true },
    /** Referral reward coupons belong to one rider: nobody else can apply them. Absent = open to everyone. */
    ownerRiderId: { type: Schema.Types.ObjectId, ref: 'Rider', index: true },
    /** Idempotency key for system-issued coupons, e.g. `referral:<recordId>:<referrer|referred>`. */
    issueKey: { type: String },
  },
  { timestamps: true },
);
couponSchema.index({ issueKey: 1 }, { unique: true, partialFilterExpression: { issueKey: { $type: 'string' } } });

const couponRedemptionSchema = new Schema(
  {
    couponId: { type: Schema.Types.ObjectId, ref: 'Coupon', required: true, index: true },
    code: { type: String, required: true, index: true },
    riderId: { type: Schema.Types.ObjectId, ref: 'Rider', required: true, index: true },
    rideId: { type: Schema.Types.ObjectId, ref: 'Ride', required: true },
    discountPaise: { type: Number, required: true },
    status: { type: String, enum: REDEMPTION_STATUSES, default: 'reserved', index: true },
  },
  { timestamps: true },
);
/** One redemption per ride: makes reserve / release safe to retry. */
couponRedemptionSchema.index({ rideId: 1 }, { unique: true });
couponRedemptionSchema.index({ couponId: 1, riderId: 1, status: 1 });
couponRedemptionSchema.index({ couponId: 1, riderId: 1, createdAt: 1 });
/** One document per preset: makes the startup seed race-safe across instances. */
couponSchema.index({ presetKey: 1 }, { unique: true, partialFilterExpression: { presetKey: { $type: 'string' } } });

export const Coupon = model('Coupon', couponSchema);
export const CouponRedemption = model('CouponRedemption', couponRedemptionSchema);
