import { Schema, model } from 'mongoose';

export const TICKET_CATEGORIES = ['RIDE_FARE', 'ACCOUNT_APP', 'REFERRALS', 'SAFETY', 'OTHER'] as const;
export const TICKET_STATUSES = ['open', 'in_progress', 'resolved'] as const;

/** Singleton (_id 'default'): helpline / WhatsApp numbers the apps fetch before login. */
const supportConfigSchema = new Schema(
  {
    _id: { type: String, default: 'default' },
    pilotSupportPhone: { type: String, default: '' },
    pilotSupportWhatsApp: { type: String, default: '' },
    customerSupportPhone: { type: String, default: '' },
    customerSupportWhatsApp: { type: String, default: '' },
    /** Customer support email (Help, account-restore requests). Empty = falls back to SUPPORT_EMAIL. */
    customerSupportEmail: { type: String, default: '' },
    /** National emergency number shown on the rider SOS sheet. Digits only; never empty (falls back to 112). */
    emergencyNumber: { type: String, default: '112' },
    /** Optional ops phone to alert on a live SOS (+91…). Empty = none. */
    sosNotifyPhone: { type: String, default: '' },
    supportHoursEn: { type: String, default: '8:00 AM – 10:00 PM' },
    supportHoursTe: { type: String, default: 'ఉదయం 8:00 – రాత్రి 10:00' },
    updatedByAdminId: { type: String, default: null },
  },
  { timestamps: { createdAt: false, updatedAt: true } },
);

export const SupportConfig = model('SupportConfig', supportConfigSchema);

/** Rider help requests ("My Conversations"). Admin replies by setting adminReply + status. */
const supportTicketSchema = new Schema(
  {
    riderId: { type: Schema.Types.ObjectId, ref: 'Rider', required: true, index: true },
    ticketCode: { type: String, required: true, unique: true },
    category: { type: String, enum: TICKET_CATEGORIES, required: true },
    subject: { type: String, required: true, maxlength: 120 },
    message: { type: String, required: true, maxlength: 1000 },
    rideId: { type: Schema.Types.ObjectId, ref: 'Ride', default: null },
    status: { type: String, enum: TICKET_STATUSES, default: 'open' },
    adminReply: { type: String, default: null },
  },
  { timestamps: true },
);
supportTicketSchema.index({ riderId: 1, createdAt: -1 });
/** Admin inbox: one status, newest first. */
supportTicketSchema.index({ status: 1, createdAt: -1 });

export const SupportTicket = model('SupportTicket', supportTicketSchema);
