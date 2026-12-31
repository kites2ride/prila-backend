import { z } from 'zod';
import { cityPricingSchema } from '../rides/pricing.js';
import { checkPolygon } from '../zones/geo.js';

/** Checked here so a malformed id is a 400, never a Mongoose CastError (500). */
const cityId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid cityId');
/** `?cityId=` on the zone / fare / commission lists; omitted = every city. */
export const cityFilterSchema = z.object({ cityId: cityId.optional() });

export const dateRangeSchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

export const pageSchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});

export const cityUpsertSchema = z.object({
  name: z.string().min(1),
  slug: z.string().min(1).regex(/^[a-z0-9-]+$/),
  enabled: z.boolean().default(true),
  timezone: z.string().default('Asia/Kolkata'),
  /** Omitted on create = the server finds the town ("<name>, India"). Omitted on edit = keep the current centre. */
  center: z
    .object({
      lng: z.number().min(-180).max(180),
      lat: z.number().min(-90).max(90),
    })
    .optional(),
  /** Optimistic lock: the version the editor loaded. */
  expectedVersion: z.number().int().positive().optional(),
  services: z.array(z.enum(['bike', 'auto', 'parcel', 'logistics'])).default([]),
  /** Prila Shakthi on/off for this city. Omitted = keep the current value. */
  shakthiEnabled: z.boolean().optional(),
  /** Night / rush-hour times + overall price cap. Omitted = keep what the city has. */
  pricing: cityPricingSchema.optional(),
});

export const zoneUpsertSchema = z
  .object({
    cityId,
    name: z.string().trim().min(1).max(80),
    enabled: z.boolean().default(true),
    type: z.enum(['service', 'blocked']).default('service'),
    /** Empty = applies to all services. */
    services: z.array(z.enum(['bike', 'auto', 'parcel', 'logistics'])).max(4).default([]),
    district: z.string().trim().max(60).default(''),
    /** GeoJSON Polygon coordinates: [[[lng,lat], ...]] — one outer ring, open or closed. */
    coordinates: z.array(z.array(z.tuple([z.number(), z.number()]))).min(1),
    /** Optimistic lock for edits: the version the editor loaded. */
    expectedVersion: z.number().int().positive().optional(),
  })
  .superRefine((v, ctx) => {
    const res = checkPolygon(v.coordinates);
    if (!res.ok) ctx.addIssue({ code: 'custom', path: ['coordinates'], message: res.message });
  });

export const servicePatchSchema = z.object({
  name: z.string().min(1).optional(),
  iconUrl: z
    .string()
    .trim()
    .max(500)
    .refine((v) => v === '' || /^https:\/\/[^\s]+$/.test(v), 'Icon URL must start with https://')
    .optional(),
  order: z.number().int().optional(),
  enabled: z.boolean().optional(),
  capacity: z.number().int().positive().optional(),
  maxWeightKg: z.number().nullable().optional(),
  minWeightKg: z.number().nullable().optional(),
});

export const fareUpsertSchema = z.object({
  cityId,
  serviceType: z.enum(['bike', 'auto', 'parcel', 'logistics']),
  // Sane ceilings catch a rupees-vs-paise typo (e.g. 8000 instead of 80) before it prices a ride at 100x.
  baseFarePaise: z.number().int().min(0).max(100_000), // ≤ ₹1,000
  perKmPaise: z.number().int().min(0).max(20_000), // ≤ ₹200 / km
  perMinutePaise: z.number().int().min(0).max(5_000), // ≤ ₹50 / min
  minimumFarePaise: z.number().int().min(0).max(200_000), // ≤ ₹2,000
  nightMultiplier: z.number().min(0.5).max(3).default(1),
  surgeMultiplier: z.number().min(0.5).max(5).default(1),
  waitingPerMinutePaise: z.number().int().min(0).max(5_000).default(100), // ≤ ₹50 / min
  freeWaitSeconds: z.number().int().min(0).max(900).default(180), // free grace at pickup, ≤ 15 min
  maxWaitingPaise: z.number().int().min(0).max(50_000).default(3000), // cap per ride, ≤ ₹500
  cancellationFeePaise: z.number().int().min(0).max(50_000).default(0), // ≤ ₹500
  platformFeePaise: z.number().int().min(0).max(50_000).default(0), // ≤ ₹500
  /** Optimistic lock: the version the editor loaded. */
  expectedVersion: z.number().int().nonnegative().optional(),
});

export const farePreviewSchema = z.object({
  cityId,
  serviceType: z.enum(['bike', 'auto', 'parcel', 'logistics']),
  distanceM: z.number().nonnegative(),
  durationSec: z.number().nonnegative(),
  /** BILLABLE waiting seconds (the grace is already subtracted by the caller). */
  waitingSec: z.number().nonnegative().default(0),
  isNight: z.boolean().default(false),
  rushMultiplier: z.number().min(1).max(1.5).default(1),
  applySurge: z.boolean().default(true),
});

/** Highest commission per mode. Seeded rate: 1500 basis points (15%), so 30% leaves double the room. */
export const COMMISSION_PERCENTAGE_MAX_BPS = 3_000; // 30%
export const COMMISSION_FIXED_MAX_PAISE = 10_000; // ₹100 per ride
export const COMMISSION_SUBSCRIPTION_MAX_PAISE = 500_000; // ₹5,000 per period
const COMMISSION_LIMITS = {
  percentage: { max: COMMISSION_PERCENTAGE_MAX_BPS, message: 'Commission can be at most 30% (3000 basis points)' },
  fixed: { max: COMMISSION_FIXED_MAX_PAISE, message: 'Fixed commission can be at most ₹100 (10000 paise) per ride' },
  subscription: { max: COMMISSION_SUBSCRIPTION_MAX_PAISE, message: 'Subscription can be at most ₹5,000 (500000 paise) per period' },
} as const;

export const commissionUpsertSchema = z
  .object({
    cityId,
    serviceType: z.enum(['bike', 'auto', 'parcel', 'logistics', 'all']).default('all'),
    mode: z.enum(['percentage', 'fixed', 'subscription']),
    /** percentage: basis points (1500 = 15%). fixed / subscription: paise. */
    value: z.number().int().nonnegative(),
    subscriptionPeriod: z.enum(['day', 'week', 'month']).optional(),
    enabled: z.boolean().default(true),
  })
  .superRefine((v, ctx) => {
    const limit = COMMISSION_LIMITS[v.mode];
    if (v.value > limit.max) ctx.addIssue({ code: 'custom', path: ['value'], message: limit.message });
  });
