import { randomInt } from 'node:crypto';
import type { Types } from 'mongoose';
import { AppError } from '../../lib/errors.js';
import { Ride } from '../rides/model.js';
import { SupportTicket, type TICKET_CATEGORIES } from './model.js';

const CODE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const LIST_LIMIT = 100;

function newTicketCode(): string {
  let s = 'TKT-';
  for (let i = 0; i < 6; i++) s += CODE_CHARS[randomInt(CODE_CHARS.length)];
  return s;
}

type TicketLike = {
  _id: Types.ObjectId;
  ticketCode: string;
  category: string;
  subject: string;
  message: string;
  rideId?: Types.ObjectId | null;
  status: string;
  adminReply?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
};

function serialize(t: TicketLike) {
  return {
    id: String(t._id),
    ticketCode: t.ticketCode,
    category: t.category,
    subject: t.subject,
    message: t.message,
    rideId: t.rideId ? String(t.rideId) : null,
    status: t.status,
    adminReply: t.adminReply ?? null,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

/** The rider's tickets, newest first (capped at the latest 100). */
export async function listTickets(riderId: string) {
  const rows = await SupportTicket.find({ riderId }).sort({ createdAt: -1 }).limit(LIST_LIMIT).lean();
  return { items: rows.map((r) => serialize(r as unknown as TicketLike)) };
}

export async function createTicket(
  riderId: string,
  input: { category: (typeof TICKET_CATEGORIES)[number]; subject: string; message: string; rideId?: string | null },
) {
  if (input.rideId) {
    const ride = await Ride.exists({ _id: input.rideId, riderId });
    if (!ride) throw new AppError('INVALID_RIDE', 'Ride not found', 400);
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const doc = await SupportTicket.create({
        riderId,
        ticketCode: newTicketCode(),
        category: input.category,
        subject: input.subject,
        message: input.message,
        rideId: input.rideId ?? null,
      });
      return serialize(doc.toObject() as unknown as TicketLike);
    } catch (err) {
      const e = err as { code?: number; keyPattern?: Record<string, unknown> };
      if (e.code === 11000 && e.keyPattern?.ticketCode) continue;
      throw err;
    }
  }
  throw new AppError('TICKET_CODE_FAILED', 'Could not create ticket, please retry', 500);
}
