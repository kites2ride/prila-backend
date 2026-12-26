import type { FastifyInstance } from 'fastify';
import { Types } from 'mongoose';
import { AppError } from '../../lib/errors.js';
import { ConfigSingleton } from '../app/model.js';
import { Pilot } from '../auth/model.js';
import { Ride, type RideStatus } from '../rides/model.js';
import { notifyEvent } from '../push/notificationService.js';
import { RideMessage, type ChatSenderRole } from './model.js';

/** Sending is open from pilot assignment until the trip starts: no typing while riding, closed once the ride ends. */
export const CHAT_SEND_STATUSES: RideStatus[] = ['pilot_assigned', 'pilot_arriving', 'pilot_arrived'];
export const CHAT_RATE_LIMIT = { max: 10, windowMs: 60_000 };
/** A new message is not pushed while the recipient still has an unread, already-notified one this recent. */
export const CHAT_PUSH_COLLAPSE_MS = 60_000;
const PREVIEW_MAX = 80;
const LIST_CAP = 200;

export type ChatMessageView = {
  id: string;
  rideId: string;
  senderRole: ChatSenderRole;
  body: string;
  createdAt: string;
  readAt: string | null;
};

type MessageDoc = {
  _id: Types.ObjectId;
  rideId: Types.ObjectId;
  senderRole: ChatSenderRole;
  body: string;
  createdAt: Date;
  readAt?: Date | null;
};

const view = (m: MessageDoc): ChatMessageView => ({
  id: String(m._id),
  rideId: String(m.rideId),
  senderRole: m.senderRole,
  body: m.body,
  createdAt: m.createdAt.toISOString(),
  readAt: m.readAt ? m.readAt.toISOString() : null,
});

/** In-ride chat is on only when ops enabled the `chat` flag in BOTH the customer and the pilot app config. */
export async function isChatEnabled(): Promise<boolean> {
  const docs = await ConfigSingleton.find({ key: { $in: ['app_config_customer', 'app_config_pilot'] } })
    .select('key value.flags')
    .lean();
  const on = (key: string) =>
    (docs.find((d) => d.key === key)?.value as { flags?: Record<string, boolean> } | undefined)?.flags?.chat === true;
  return on('app_config_customer') && on('app_config_pilot');
}

/** Whitespace collapsed and cut short, for push titles / inbox rows. */
export function chatPreview(body: string): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  return flat.length > PREVIEW_MAX ? `${flat.slice(0, PREVIEW_MAX - 1)}…` : flat;
}

/** The ride, if `user` is its rider or its currently assigned pilot. Anyone else gets 403 (404 when it does not exist). */
async function rideFor(rideId: string, user: { id: string; role: ChatSenderRole }) {
  const ride = await Ride.findById(rideId).select('riderId pilotId status').lean();
  if (!ride) throw new AppError('NOT_FOUND', 'Ride not found', 404);
  const mine =
    user.role === 'rider'
      ? String(ride.riderId) === user.id
      : !!ride.pilotId && String(ride.pilotId) === user.id;
  if (!mine) throw new AppError('FORBIDDEN', 'Forbidden', 403);
  return ride;
}

/**
 * The conversation with the ride's current pilot (oldest first), optionally only messages after `after`.
 * Reading marks the other side's messages as read. Works after the ride ends (read-only) until the TTL removes them.
 */
export async function listMessages(rideId: string, user: { id: string; role: ChatSenderRole }, after?: string) {
  const ride = await rideFor(rideId, user);
  const enabled = await isChatEnabled();
  const canSend = enabled && CHAT_SEND_STATUSES.includes(ride.status as RideStatus);
  if (!ride.pilotId) return { items: [] as ChatMessageView[], canSend: false, enabled, status: ride.status };
  const filter: Record<string, unknown> = { rideId: ride._id, pilotId: ride.pilotId };
  if (after) filter.createdAt = { $gt: new Date(after) };
  const docs = (await RideMessage.find(filter).sort({ createdAt: 1 }).limit(LIST_CAP).lean()) as unknown as MessageDoc[];
  const other: ChatSenderRole = user.role === 'rider' ? 'pilot' : 'rider';
  const unread = docs.filter((d) => d.senderRole === other && !d.readAt).map((d) => d._id);
  if (unread.length) {
    const now = new Date();
    await RideMessage.updateMany({ _id: { $in: unread }, readAt: { $exists: false } }, { $set: { readAt: now } });
    for (const d of docs) if (unread.some((u) => u.equals(d._id))) d.readAt = now;
  }
  return { items: docs.map(view), canSend, enabled, status: ride.status };
}

export async function sendMessage(
  app: FastifyInstance,
  rideId: string,
  user: { id: string; role: ChatSenderRole },
  body: string,
): Promise<ChatMessageView> {
  if (!(await isChatEnabled())) throw new AppError('CHAT_DISABLED', 'Chat is not available right now', 403);
  const ride = await rideFor(rideId, user);
  if (!CHAT_SEND_STATUSES.includes(ride.status as RideStatus) || !ride.pilotId) {
    throw new AppError('CHAT_CLOSED', 'Chat is closed for this ride', 409);
  }
  const senderId = new Types.ObjectId(user.id);
  const recent = await RideMessage.countDocuments({
    senderId,
    rideId: ride._id,
    createdAt: { $gt: new Date(Date.now() - CHAT_RATE_LIMIT.windowMs) },
  });
  if (recent >= CHAT_RATE_LIMIT.max) {
    throw new AppError('RATE_LIMITED', 'Too many messages. Please wait a moment.', 429);
  }

  const doc = (await RideMessage.create({
    rideId: ride._id,
    pilotId: ride.pilotId,
    senderRole: user.role,
    senderId,
    body,
  })) as unknown as MessageDoc;
  const message = view(doc);

  try {
    app.io?.of('/rider').to(`ride:${rideId}`).emit('ride:message', message);
    app.io?.of('/pilot').to(`ride:${rideId}`).emit('ride:message', message);
  } catch {
    /* socket optional in tests */
  }

  // Collapse bursts: if the recipient already has an unread message from this side sent within the window, they have
  // a notification waiting and the open chat will show this one too.
  const alreadyNotified = await RideMessage.exists({
    rideId: ride._id,
    pilotId: ride.pilotId,
    senderRole: user.role,
    readAt: { $exists: false },
    _id: { $ne: doc._id },
    createdAt: { $gt: new Date(doc.createdAt.getTime() - CHAT_PUSH_COLLAPSE_MS) },
  });
  if (!alreadyNotified) {
    const preview = chatPreview(body);
    if (user.role === 'pilot') {
      const pilot = await Pilot.findById(ride.pilotId).select('name').lean();
      const senderName = pilot?.name?.trim().split(/\s+/)[0];
      void notifyEvent('CHAT_MESSAGE', String(ride.riderId), { rideId, preview, ...(senderName ? { senderName } : {}) });
    } else {
      void notifyEvent('CHAT_MESSAGE_PILOT', String(ride.pilotId), { rideId, preview });
    }
  }
  return message;
}

/** Ops / dispute review: the full log for one ride (every pilot it had), oldest first, read-only. */
export async function adminListMessages(rideId: string) {
  const exists = await Ride.exists({ _id: rideId });
  if (!exists) throw new AppError('NOT_FOUND', 'Ride not found', 404);
  const docs = await RideMessage.find({ rideId: new Types.ObjectId(rideId) })
    .sort({ createdAt: 1 })
    .limit(1000)
    .lean();
  return {
    items: (docs as unknown as Array<MessageDoc & { pilotId: Types.ObjectId; senderId: Types.ObjectId }>).map((d) => ({
      ...view(d),
      pilotId: String(d.pilotId),
      senderId: String(d.senderId),
    })),
  };
}
