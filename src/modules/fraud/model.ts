import { Schema, model } from 'mongoose';

export const FRAUD_FLAG_TYPES = [
  'SELF_RIDE_BLOCKED',
  'REPEAT_PAIR_CAP',
  'SHARED_DEVICE',
  /** Pilot reported cash NOT collected on a cash ride (commission held as disputed dues). */
  'CASH_NOT_COLLECTED',
  /** Trip completed with no real movement / implausibly short (rewards skipped). */
  'SUSPICIOUS_TRIP',
  /** Pilot app sent a location flagged as mock / fake GPS. */
  'MOCK_LOCATION',
] as const;
export type FraudFlagType = (typeof FRAUD_FLAG_TYPES)[number];

export const FRAUD_FLAG_STATUSES = ['open', 'dismissed', 'actioned'] as const;
export type FraudFlagStatus = (typeof FRAUD_FLAG_STATUSES)[number];

/**
 * A rule-based "look at this" marker for ops. Flags never block or ban anyone by themselves: they are
 * evidence for a human review (GET/PATCH /admin/fraud/flags).
 */
const fraudFlagSchema = new Schema(
  {
    type: { type: String, enum: FRAUD_FLAG_TYPES, required: true },
    riderId: { type: Schema.Types.ObjectId, ref: 'Rider' },
    pilotId: { type: Schema.Types.ObjectId, ref: 'Pilot' },
    rideId: { type: Schema.Types.ObjectId, ref: 'Ride' },
    deviceId: { type: String },
    details: { type: Schema.Types.Mixed },
    status: { type: String, enum: FRAUD_FLAG_STATUSES, default: 'open' },
    /** Makes a repeated trigger (re-register, re-settle) one flag instead of many. */
    dedupeKey: { type: String },
    note: { type: String },
    reviewedBy: { type: String },
    reviewedAt: { type: Date },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
fraudFlagSchema.index({ status: 1, createdAt: -1 });
fraudFlagSchema.index({ type: 1, status: 1, createdAt: -1 });
fraudFlagSchema.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } });

export const FraudFlag = model('FraudFlag', fraudFlagSchema, 'fraud_flags');
