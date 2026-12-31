import { z } from 'zod';
import { TICKET_CATEGORIES, TICKET_STATUSES } from './model.js';

/**
 * Indian mobile (6-9 start, 10 digits; optional +91 / 91 / 0 prefix) -> "+91XXXXXXXXXX".
 * Toll-free helplines (1800 / 1860 + 6-7 digits) are kept as plain digits. Returns null when malformed.
 */
export function normalizeIndianNumber(raw: string): string | null {
  const s = raw.replace(/[\s\-().]/g, '');
  if (!/^\+?\d+$/.test(s)) return null;
  let digits = s.startsWith('+') ? s.slice(1) : s;
  if (s.startsWith('+') && !digits.startsWith('91')) return null;
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  if (/^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
  if (!s.startsWith('+') && /^1(800|860)\d{6,7}$/.test(s)) return s;
  return null;
}

const phoneField = z
  .string()
  .trim()
  .min(1, 'Required')
  .transform((v, ctx) => {
    const n = normalizeIndianNumber(v);
    if (!n) {
      ctx.addIssue({ code: 'custom', message: 'Enter a valid Indian mobile or helpline number' });
      return z.NEVER;
    }
    return n;
  });

/** Digits only, 3-15 (112, 100, 1091 ...). Empty -> '112'. */
const emergencyField = z
  .string()
  .trim()
  .transform((v) => v.replace(/[\s\-]/g, ''))
  .transform((v, ctx) => {
    if (v === '') return '112';
    if (!/^\d{3,15}$/.test(v)) {
      ctx.addIssue({ code: 'custom', message: 'Digits only, 3 to 15 digits' });
      return z.NEVER;
    }
    return v;
  });

/** Optional ops alert number: '' clears it, otherwise the same Indian phone rules as the other numbers. */
const optionalPhoneField = z
  .string()
  .trim()
  .transform((v, ctx) => {
    if (v === '') return '';
    const n = normalizeIndianNumber(v);
    if (!n) {
      ctx.addIssue({ code: 'custom', message: 'Enter a valid Indian mobile or helpline number' });
      return z.NEVER;
    }
    return n;
  });

const hoursField = z.string().trim().min(1, 'Required').max(80);

export const supportConfigUpdateSchema = z
  .object({
    pilotSupportPhone: phoneField,
    pilotSupportWhatsApp: phoneField,
    customerSupportPhone: phoneField,
    customerSupportWhatsApp: phoneField,
    /** '' = fall back to the SUPPORT_EMAIL env default. */
    customerSupportEmail: z.string().trim().toLowerCase().max(120).email('Enter a valid email address').or(z.literal('')),
    emergencyNumber: emergencyField,
    sosNotifyPhone: optionalPhoneField,
    supportHoursEn: hoursField,
    supportHoursTe: hoursField,
  })
  .partial()
  .refine((o) => Object.keys(o).length > 0, { message: 'Provide at least one field' });

export const adminTicketsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(50).default(20),
  status: z.enum(TICKET_STATUSES).optional(),
});

export const adminTicketUpdateSchema = z
  .object({
    status: z.enum(TICKET_STATUSES).optional(),
    /** Shown to the rider in the app. */
    reply: z.string().trim().min(1).max(1000).optional(),
  })
  .refine((b) => b.status !== undefined || b.reply !== undefined, { message: 'Send a reply or a status' });

export const ticketCreateSchema = z.object({
  category: z.enum(TICKET_CATEGORIES),
  subject: z.string().trim().min(1).max(120),
  message: z.string().trim().min(1).max(1000),
  rideId: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid ride id').nullish(),
});
