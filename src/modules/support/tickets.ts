import { randomInt } from 'node:crypto';
import { Types } from 'mongoose';
import { AppError } from '../../lib/errors.js';
import { AdminAuditLog } from '../app/model.js';
import { Rider } from '../auth/model.js';
import { notifyEvent } from '../push/notificationService.js';
import { Ride } from '../rides/model.js';
import { SupportTicket, type TICKET_CATEGORIES, type TICKET_STATUSES } from './model.js';

type TicketStatus = (typeof TICKET_STATUSES)[number];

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

/* ───────────────────────── admin side ───────────────────────── */

type RiderContact = { _id: unknown; name?: string | null; phone?: string | null };

function serializeForAdmin(t: TicketLike & { riderId: Types.ObjectId }, rider?: RiderContact | null) {
  const phone = rider?.phone && !rider.phone.startsWith('deleted:') ? rider.phone : null;
  return { ...serialize(t), rider: { id: String(t.riderId), name: rider?.name ?? null, phone } };
}

/** Support inbox, newest first. `open` = how many tickets nobody has picked up yet, whatever the filter. */
export async function listTicketsForAdmin(q: { page: number; limit: number; status?: TicketStatus }) {
  const filter = q.status ? { status: q.status } : {};
  const [rows, total, open] = await Promise.all([
    SupportTicket.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .lean(),
    SupportTicket.countDocuments(filter),
    SupportTicket.countDocuments({ status: 'open' }),
  ]);
  const riders = await Rider.find({ _id: { $in: rows.map((r) => r.riderId) } }).select('name phone').lean();
  const byId = new Map(riders.map((r) => [String(r._id), r]));
  return { items: rows.map((r) => serializeForAdmin(r, byId.get(String(r.riderId)))), page: q.page, limit: q.limit, total, open };
}

/**
 * Admin answers a ticket and / or moves its status. A reply to an untouched ticket marks it "in progress" unless a status
 * is sent. The rider is told when there is a new reply or the ticket is resolved.
 */
export async function updateTicket(actor: string, id: string, input: { status?: TicketStatus; reply?: string }) {
  const before = Types.ObjectId.isValid(id) ? await SupportTicket.findById(id).lean() : null;
  if (!before) throw new AppError('NOT_FOUND', 'Ticket not found', 404);
  const status = input.status ?? (input.reply && before.status === 'open' ? 'in_progress' : before.status);
  const adminReply = input.reply ?? before.adminReply ?? null;
  const updated = await SupportTicket.findOneAndUpdate(
    // Unchanged since it was read above: two admins answering together must not silently overwrite each other.
    { _id: id, updatedAt: before.updatedAt },
    { $set: { status, adminReply } },
    { returnDocument: 'after' },
  ).lean();
  if (!updated) throw new AppError('CONFLICT', 'Someone else just updated this ticket. Refresh and try again.', 409);
  await AdminAuditLog.create({
    actor,
    action: 'support_ticket.update',
    key: 'support_ticket',
    before: { status: before.status, adminReply: before.adminReply ?? null },
    after: { status, adminReply },
    meta: { ticketId: id, ticketCode: before.ticketCode },
  });
  const newReply = adminReply !== (before.adminReply ?? null);
  if (newReply || (status === 'resolved' && before.status !== 'resolved')) {
    void notifyEvent(newReply ? 'SUPPORT_REPLY' : 'SUPPORT_RESOLVED', String(before.riderId), { ticketCode: before.ticketCode });
  }
  return serializeForAdmin(updated, await Rider.findById(before.riderId).select('name phone').lean());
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
