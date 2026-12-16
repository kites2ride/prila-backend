import { z } from 'zod';

/** What the apps may send: trimmed, upper-cased. Anything not shaped like a code is rejected as an unknown code. */
export const referralCodeInput = z
  .string()
  .transform((v) => v.trim().toUpperCase())
  .pipe(z.string().min(1).max(20));

export const applySchema = z.object({ referralCode: referralCodeInput });

export const meQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  page: z.coerce.number().int().min(1).default(1),
});

const int = (min: number, max: number) => z.number().int().min(min).max(max);

/** PUT /admin/settings/referrals: full replace. Money is integer paise. Unknown keys (e.g. the legacy riderDiscountPercentage from a stale admin tab) are stripped, not rejected. */
export const settingsUpdateSchema = z.object({
  enabled: z.boolean(),
  riderRequiredTrips: int(1, 50),
  riderRewardAmount: int(100, 100_000),
  riderCouponValidityDays: int(1, 365),
  pilotRequiredTrips: int(1, 500),
  pilotRewardAmount: int(100, 1_000_000),
});
