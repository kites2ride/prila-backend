import { Schema, model } from 'mongoose';

export const REFERRAL_USER_TYPES = ['PILOT', 'CUSTOMER'] as const;
export const REFERRAL_STATUSES = ['PENDING', 'QUALIFIED', 'CREDITED', 'REJECTED'] as const;

/** One row per referred user (unique `referredUserId`): a person can be referred once, ever. Money is integer paise. */
const referralRecordSchema = new Schema(
  {
    userType: { type: String, enum: REFERRAL_USER_TYPES, required: true },
    referrerUserId: { type: Schema.Types.ObjectId, required: true, index: true },
    referredUserId: { type: Schema.Types.ObjectId, required: true, unique: true },
    codeUsed: { type: String, required: true },
    status: { type: String, enum: REFERRAL_STATUSES, default: 'PENDING', index: true },
    completedTripsCount: { type: Number, default: 0, min: 0 },
    /** Snapshots of the config at creation time: later config changes never move the goalposts. */
    requiredTrips: { type: Number, required: true, min: 1 },
    rewardPaise: { type: Number, required: true, min: 0 },
    qualifiedAt: { type: Date },
    creditedAt: { type: Date },
    /** Last 50 rides already counted for this record, so a ride can never be counted twice. */
    countedRideIds: { type: [String], default: [], select: false },
  },
  { timestamps: true },
);
referralRecordSchema.index({ referrerUserId: 1, userType: 1, createdAt: -1 });

export const ReferralRecord = model('ReferralRecord', referralRecordSchema);

/** Singleton (_id 'default'): the one source of truth for referral rules. Money is integer paise. */
const referralSettingsSchema = new Schema(
  {
    _id: { type: String, default: 'default' },
    enabled: { type: Boolean, default: true },
    riderRequiredTrips: { type: Number, default: 1, min: 1 },
    riderRewardAmount: { type: Number, default: 3000, min: 1 },
    riderCouponValidityDays: { type: Number, default: 30, min: 1 },
    pilotRequiredTrips: { type: Number, default: 10, min: 1 },
    pilotRewardAmount: { type: Number, default: 10000, min: 1 },
    updatedByAdminId: { type: String, default: null },
  },
  { timestamps: { createdAt: false, updatedAt: true } },
);

export const ReferralSettings = model('ReferralSettings', referralSettingsSchema);
