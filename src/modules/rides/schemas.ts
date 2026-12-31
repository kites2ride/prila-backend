import { z } from 'zod';
import { RIDER_CANCEL_REASONS } from './cancelPolicy.js';

/** Longest place name / address stored on quotes and rides. */
const PLACE_TEXT_MAX = 250;

const latLng = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  name: z.string().max(PLACE_TEXT_MAX).optional(),
  address: z.string().max(PLACE_TEXT_MAX).optional(),
});

export const estimateSchema = z.object({
  serviceType: z.enum(['bike', 'auto', 'parcel', 'logistics']),
  pickup: latLng,
  drop: latLng,
  /** Hint only: the pricing city is resolved on the server from the pickup point. Must be a 24-hex id when sent. */
  cityId: z.string().regex(/^[a-f\d]{24}$/i, 'cityId must be a city id').optional(),
  couponCode: z.string().optional(),
  /** Prila Shakthi (women-only) request. `shakti` is the old app name for the same flag. */
  shakthiRequested: z.boolean().optional(),
  shakti: z.boolean().optional(),
  paymentMethod: z.enum(['cash', 'upi']).default('cash'),
});

export const bookSchema = z.object({
  quoteId: z.string().min(8),
  idempotencyKey: z.string().min(8).max(64),
  paymentMethod: z.enum(['cash', 'upi']).default('cash'),
  /** Optional admin coupon code, re-validated server-side at booking. */
  couponCode: z.string().trim().min(1).max(32).optional(),
  /** Parcels: who pays — sender at pickup or receiver at drop. Ignored for rides. */
  payAt: z.enum(['pickup', 'drop']).optional(),
});

export const PILOT_CANCEL_REASONS = [
  'vehicle_problem',
  'pickup_too_far',
  'rider_not_reachable',
  'personal_emergency',
  'sender_refused_payment', // parcel, pay at pickup: ends the request instead of re-searching
  'MALE_PASSENGER_ON_SHAKTHI', // Shakthi ride only (women pilots): no penalty, counts a strike on the rider
  'other',
] as const;

export const pilotCancelSchema = z
  .object({
    reasonCode: z.enum(PILOT_CANCEL_REASONS),
    reasonText: z.string().trim().max(200).optional(),
  })
  .refine((v) => v.reasonCode !== 'other' || (v.reasonText?.length ?? 0) >= 3, {
    message: 'Tell us the reason',
    path: ['reasonText'],
  });

export const resolvePaymentIssueSchema = z.object({
  note: z.string().trim().min(3).max(300),
  /**
   * What happened to the disputed cash: 'collected' = ops confirmed it was paid -> the commission becomes real
   * dues the pilot owes (default, so an older admin panel never silently forgives a liability);
   * 'waived' = ops accepted the refusal -> the held commission is cleared.
   */
  outcome: z.enum(['collected', 'waived']).default('collected'),
});

export const waiveCancelFeeSchema = z.object({ note: z.string().trim().min(3).max(300) });

export const cancelSchema = z.object({
  reasonCode: z.string().min(1),
  reasonText: z.string().optional(),
  idempotencyKey: z.string().min(8).max(64).optional(),
});

/** Rider cancel (POST /rides/:id/cancel). Admin cancel keeps the looser cancelSchema. */
export const riderCancelSchema = z.object({
  reasonCode: z.enum(RIDER_CANCEL_REASONS),
  reasonText: z.string().trim().max(200).optional(),
  /** "Find another Captain": cancel this pilot and search again (only for pilot-fault reasons). */
  rematch: z.boolean().optional(),
  idempotencyKey: z.string().min(8).max(64).optional(),
});

export const acceptSchema = z.object({
  idempotencyKey: z.string().min(8).max(64),
});

export const skipSchema = z.object({
  idempotencyKey: z.string().min(8).max(64).optional(),
});

/** Optional: the pilot's GPS at the moment of tapping Arrived. Both or neither. */
export const arrivedSchema = z
  .object({
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
  })
  .refine((b) => (b.lat == null) === (b.lng == null), { message: 'lat and lng go together' });

export const startSchema = z.object({
  otp: z.string().regex(/^\d{4}$/),
  idempotencyKey: z.string().min(8).max(64),
  /** Parcel, pay at pickup: pilot confirms the sender paid before starting. */
  cashCollected: z.boolean().optional(),
});

export const completeSchema = z.object({
  idempotencyKey: z.string().min(8).max(64),
  collectedCash: z.boolean().default(true),
  /** Why cash was not collected (collectedCash=false). */
  notCollectedReason: z.enum(['receiver_refused', 'rider_refused', 'other']).optional(),
});

export const boostSchema = z.object({
  /** TOTAL boost wanted (paise), not an increment: a double tap can never charge twice. */
  boostPaise: z.number().int().positive(),
});

export const rateSchema = z.object({
  rating: z.number().int().min(1).max(5),
  tags: z.array(z.string().max(40)).max(10).default([]),
});

export const locationSchema = z.object({
  lat: z.number(),
  lng: z.number(),
  /** Legacy name for headingDeg. */
  heading: z.number().optional(),
  headingDeg: z.number().min(0).max(360).optional(),
  speedMps: z.number().nonnegative().optional(),
  /** Mock-GPS defence: the phone's own "this fix is mocked" flag. A mocked ping is rejected (reason mock_location) and flagged. */
  isMocked: z.boolean().optional(),
  /** GPS accuracy radius in metres (either name). */
  accuracy: z.number().min(0).max(100_000).optional(),
  accuracyM: z.number().min(0).max(100_000).optional(),
  /** When the fix was taken: ISO-8601 (UTC) or epoch ms. Server clamps it to server time +/- the tolerance. */
  recordedAt: z.union([z.string().datetime({ offset: true }), z.number().int().positive()]).optional(),
});

export const pilotOnlineSchema = locationSchema.extend({
  online: z.boolean(),
});

export const placesSuggestSchema = z.object({
  q: z.string().min(2).max(80),
});
