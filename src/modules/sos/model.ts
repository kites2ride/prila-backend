import { Schema, model, Types } from 'mongoose';

export const SOS_STATUSES = ['OPEN', 'ACKNOWLEDGED', 'RESOLVED'] as const;
export type SosStatus = (typeof SOS_STATUSES)[number];
/** Most recent location pings kept on one alert. */
export const SOS_HISTORY_CAP = 100;

const sosPointSchema = new Schema(
  {
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    accuracyMeters: { type: Number, default: null },
    capturedAt: { type: Date, required: true },
  },
  { _id: false },
);

const sosContactSchema = new Schema(
  { name: { type: String }, phone: { type: String } },
  { _id: false },
);

/**
 * Live SOS from a rider or pilot. Legacy rows (written before the live-GPS pipeline) hold lowercase
 * `open | ack | closed` statuses and only riderId / lat / lng / note; they are normalised when read (sos/service.ts).
 */
const sosSchema = new Schema(
  {
    /** Legacy: the rider who raised the alert (still filled for rider alerts). */
    riderId: { type: Types.ObjectId, index: true },
    rideId: { type: Types.ObjectId, ref: 'Ride', index: true },
    userId: { type: Types.ObjectId, index: true },
    userRole: { type: String, enum: ['CUSTOMER', 'PILOT'] },
    userPhone: { type: String },
    userName: { type: String },
    pilotId: { type: Types.ObjectId, ref: 'Pilot' },
    pilotName: { type: String },
    pilotPhone: { type: String },
    vehicleNumber: { type: String },
    /** Uppercase workflow status; legacy rows may still hold 'open' | 'ack' | 'closed'. */
    status: { type: String, default: 'OPEN', index: true },
    initialLocation: { type: sosPointSchema },
    latestLocation: { type: sosPointSchema },
    locationHistory: { type: [sosPointSchema], default: [] },
    mapsUrl: { type: String },
    /** The rider's emergency contact (family) so ops can call them in one tap. Phone is +91XXXXXXXXXX. */
    emergencyContact: { type: sosContactSchema },
    /** Legacy flat coordinates + rider note. */
    lat: { type: Number },
    lng: { type: Number },
    note: { type: String },
    notes: { type: String },
    ackBy: { type: String },
    ackAt: { type: Date },
    resolvedBy: { type: String },
    resolvedAt: { type: Date },
  },
  { timestamps: true },
);
sosSchema.index({ status: 1, createdAt: -1 });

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
    /** Mismatch reports only: false = over the per-rider limit, so it cannot help to pause the pilot. */
    countsTowardPause: { type: Boolean },
    note: { type: String },
    resolvedBy: { type: String },
    resolvedAt: { type: Date },
    resolution: { type: String },
  },
  { timestamps: true },
);
safetyAlertSchema.index({ status: 1, severity: 1, createdAt: -1 });
safetyAlertSchema.index({ type: 1, pilotId: 1, createdAt: -1 });
safetyAlertSchema.index({ type: 1, riderId: 1, createdAt: -1 });

export const SafetyAlert = model('SafetyAlert', safetyAlertSchema);
