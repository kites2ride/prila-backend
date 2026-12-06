import { Schema, model, Types } from 'mongoose';

const sosSchema = new Schema(
  {
    riderId: { type: Types.ObjectId, required: true, index: true },
    rideId: { type: Types.ObjectId, ref: 'Ride', index: true },
    lat: { type: Number },
    lng: { type: Number },
    note: { type: String },
    status: { type: String, enum: ['open', 'ack', 'closed'], default: 'open', index: true },
    ackBy: { type: String },
    ackAt: { type: Date },
  },
  { timestamps: true },
);

export const SosAlert = model('SosAlert', sosSchema);

/** Ops safety queue for Prila Shakthi: pilot identity mismatches and riders flagged by pilots. */
export const SAFETY_ALERT_TYPES = ['SHAKTHI_PILOT_MISMATCH', 'SHAKTHI_RIDER_FLAGGED'] as const;

const safetyAlertSchema = new Schema(
  {
    type: { type: String, enum: SAFETY_ALERT_TYPES, required: true, index: true },
    severity: { type: String, enum: ['high', 'medium'], default: 'high' },
    status: { type: String, enum: ['open', 'resolved'], default: 'open', index: true },
    rideId: { type: Types.ObjectId, ref: 'Ride' },
    pilotId: { type: Types.ObjectId, ref: 'Pilot' },
    riderId: { type: Types.ObjectId, ref: 'Rider' },
    note: { type: String },
    resolvedBy: { type: String },
    resolvedAt: { type: Date },
    resolution: { type: String },
  },
  { timestamps: true },
);
safetyAlertSchema.index({ status: 1, severity: 1, createdAt: -1 });

export const SafetyAlert = model('SafetyAlert', safetyAlertSchema);
