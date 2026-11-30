import { Schema, model, Types } from 'mongoose';

const nudgeRuleSchema = new Schema(
  {
    code: { type: String, required: true, unique: true },
    title: { type: String, required: true },
    body: { type: String, required: true },
    audience: { type: String, enum: ['rider', 'pilot', 'both'], default: 'rider' },
    trigger: {
      type: String,
      enum: ['idle_pilot_online', 'rider_inactive_days', 'rider_no_ride_24h', 'abandoned_search', 'manual'],
      default: 'manual',
    },
    threshold: { type: Number, default: 3 },
    enabled: { type: Boolean, default: false },
    deepLink: { type: String },
    cityId: { type: Types.ObjectId, ref: 'City' },
    lastRunAt: { type: Date },
  },
  { timestamps: true },
);

export const NudgeRule = model('NudgeRule', nudgeRuleSchema);

/**
 * One row per rider: their most recent successful fare estimate. Powers the 20-minute "still heading
 * there?" nudge. `nudgedAt` is claimed (set) BEFORE the push goes out, so a session is never nudged twice.
 * `pickup` is also the rider's last known location for area-targeted broadcasts.
 */
const rideSearchSessionSchema = new Schema({
  riderId: { type: Types.ObjectId, ref: 'Rider', required: true, unique: true },
  serviceType: { type: String },
  dropName: { type: String },
  pickup: {
    type: { type: String, enum: ['Point'], default: 'Point' },
    coordinates: { type: [Number] }, // [lng, lat]
  },
  checkedAt: { type: Date, required: true },
  nudgedAt: { type: Date, default: null },
});
rideSearchSessionSchema.index({ checkedAt: 1 }, { expireAfterSeconds: 7 * 86_400 });

export const RideSearchSession = model('RideSearchSession', rideSearchSessionSchema, 'ride_search_sessions');
