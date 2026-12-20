import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { encryptSecret } from '../../lib/secretBox.js';
import { Pilot } from '../auth/model.js';

/**
 * Optional payout destination, added during sign-up or later from Earnings.
 * The full bank account number is AES-256-GCM encrypted at rest and is NEVER returned by the API;
 * responses carry only `accountLast4`. Nothing here is logged (see the pino redact list in app.ts).
 */

const holder = z.string().trim().min(2, 'Enter the account holder name').max(80);

export const payoutSchema = z.discriminatedUnion('method', [
  z
    .object({
      method: z.literal('bank'),
      holderName: holder,
      accountNumber: z.string().trim().regex(/^\d{9,18}$/, 'Account number must be 9 to 18 digits'),
      confirmAccountNumber: z.string().trim(),
      ifsc: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'Enter a valid IFSC, e.g. SBIN0001234'),
    })
    .refine((v) => v.accountNumber === v.confirmAccountNumber, {
      message: 'Account numbers do not match',
      path: ['confirmAccountNumber'],
    }),
  z.object({
    method: z.literal('upi'),
    holderName: holder.optional(),
    upiId: z
      .string()
      .trim()
      .toLowerCase()
      // Strict format (case-folded above): handle 2-256 of [a-z0-9.-_], '@', then a 2-64 letter PSP handle.
      .regex(/^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/, 'Enter a valid UPI ID, e.g. name@upi'),
  }),
]);

export type PayoutInput = z.infer<typeof payoutSchema>;

type PayoutDoc = {
  method?: string | null;
  holderName?: string | null;
  accountLast4?: string | null;
  ifsc?: string | null;
  upiId?: string | null;
  updatedAt?: Date | null;
};

/** Safe summary for the app: never the full account number. */
export function payoutSummary(p: PayoutDoc | null | undefined) {
  if (!p?.method) return { set: false as const };
  return {
    set: true as const,
    method: p.method,
    holderName: p.holderName ?? null,
    accountLast4: p.accountLast4 ?? null,
    ifsc: p.ifsc ?? null,
    upiId: p.upiId ?? null,
    updatedAt: p.updatedAt ?? null,
  };
}

export async function getPayout(pilotId: string) {
  const p = await Pilot.findById(pilotId).select('payout').lean();
  if (!p) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  return payoutSummary(p.payout);
}

export async function savePayout(pilotId: string, input: PayoutInput) {
  const payout =
    input.method === 'bank'
      ? {
          method: 'bank' as const,
          holderName: input.holderName,
          accountEnc: encryptSecret(input.accountNumber),
          accountLast4: input.accountNumber.slice(-4),
          ifsc: input.ifsc,
          upiId: undefined,
          updatedAt: new Date(),
        }
      : {
          method: 'upi' as const,
          holderName: input.holderName,
          accountEnc: undefined,
          accountLast4: undefined,
          ifsc: undefined,
          upiId: input.upiId,
          updatedAt: new Date(),
        };
  // Replaces the whole destination so switching bank ↔ UPI never leaves stale fields behind.
  const updated = await Pilot.findOneAndUpdate({ _id: pilotId }, { $set: { payout } }, { returnDocument: 'after' })
    .select('payout')
    .lean();
  if (!updated) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  return payoutSummary(updated.payout);
}

export async function clearPayout(pilotId: string) {
  await Pilot.updateOne({ _id: pilotId }, { $unset: { payout: 1 } });
  return { set: false as const };
}
