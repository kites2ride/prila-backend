import { Schema, model, Types } from 'mongoose';

export const CHAT_SENDER_ROLES = ['rider', 'pilot'] as const;
export type ChatSenderRole = (typeof CHAT_SENDER_ROLES)[number];
export const CHAT_BODY_MAX = 500;
/** Messages are kept as long as ride disputes can be raised, then MongoDB removes them (TTL index below). */
export const CHAT_RETENTION_DAYS = 90;

/**
 * One in-ride text message between a ride's rider and its assigned pilot. `pilotId` is the pilot assigned when the
 * message was sent, so after a reassignment the new pilot never sees the earlier pilot's conversation.
 */
const rideMessageSchema = new Schema(
  {
    rideId: { type: Types.ObjectId, ref: 'Ride', required: true },
    pilotId: { type: Types.ObjectId, ref: 'Pilot', required: true },
    senderRole: { type: String, enum: CHAT_SENDER_ROLES, required: true },
    senderId: { type: Types.ObjectId, required: true },
    body: { type: String, required: true, maxlength: CHAT_BODY_MAX },
    readAt: { type: Date },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

rideMessageSchema.index({ rideId: 1, createdAt: 1 });
rideMessageSchema.index({ senderId: 1, rideId: 1, createdAt: -1 });
rideMessageSchema.index({ createdAt: 1 }, { expireAfterSeconds: CHAT_RETENTION_DAYS * 86_400 });

export const RideMessage = model('RideMessage', rideMessageSchema, 'ride_messages');
