import { z } from 'zod';

export const earningsQuerySchema = z.object({
  range: z.enum(['today', 'week', 'month']).default('today'),
});

/**
 * Payouts always go to the pilot's SAVED KYC payout destination (PUT /pilot/payout). `method` and `upiId` are
 * still accepted so older apps do not break, but they are IGNORED by the server.
 */
export const payoutRequestSchema = z.object({
  amountPaise: z.number().int().positive(),
  method: z.string().max(20).optional(),
  upiId: z.string().max(256).optional(),
});

export const payoutProcessSchema = z.object({
  action: z.enum(['approve', 'pay', 'reject']),
  adminNote: z.string().max(500).optional(),
});

export const duesSettleSchema = z.object({
  amountPaise: z.number().int().positive(),
  note: z.string().max(500).optional(),
  /** Retry-safe: the same key applies once. */
  idempotencyKey: z.string().trim().min(8).max(64).optional(),
});

export const suspendSchema = z.object({
  reason: z.string().min(3).max(500),
});

export const pageSchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(50).default(20),
});
