import { z } from 'zod';

export const pushTokenSchema = z.object({
  pushToken: z.string().min(8).max(512),
  platform: z.enum(['android', 'ios', 'web']),
  deviceId: z.string().trim().min(8).max(128).optional(),
});

/** POST /notifications/token: same token model as /devices/push-token plus app version + OS permission. */
export const notificationTokenSchema = z.object({
  token: z.string().min(8).max(512),
  platform: z.enum(['android', 'ios', 'web']),
  appVersion: z.string().max(40).optional(),
  deviceId: z.string().trim().min(8).max(128).optional(),
  notificationsEnabled: z.boolean().default(true),
});

export const preferencesSchema = z.object({
  promoOptIn: z.boolean(),
});

const audienceEnum = z.enum(['all_customers', 'all_pilots', 'inactive_customers_7d', 'new_customers_0_rides', 'single_phone']);

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

/** One city OR a radius around a point; never both, and a radius needs all three numbers. */
export const areaFilterSchema = z
  .object({
    cityId: objectId.optional(),
    centerLat: z.number().min(-90).max(90).optional(),
    centerLng: z.number().min(-180).max(180).optional(),
    radiusKm: z.number().min(0.1).max(200).optional(),
  })
  .refine((a) => !(a.cityId && (a.centerLat !== undefined || a.centerLng !== undefined || a.radiusKm !== undefined)), {
    message: 'Pick a city or a radius, not both',
  })
  .refine((a) => [a.centerLat, a.centerLng, a.radiusKm].every((v) => v === undefined) || [a.centerLat, a.centerLng, a.radiusKm].every((v) => v !== undefined), {
    message: 'A radius needs latitude, longitude and radius (km)',
  });

const noAreaForSinglePhone = (v: { audience: string; areaFilter?: unknown }) => v.audience !== 'single_phone' || !v.areaFilter;

export const broadcastSchema = z
  .object({
    audience: audienceEnum,
    targetPhone: z.string().trim().max(20).optional(),
    title: z.string().trim().min(1).max(65),
    body: z.string().trim().min(1).max(200),
    imageUrl: z.string().trim().url().max(2048).optional().or(z.literal('').transform(() => undefined)),
    deepLinkRoute: z.enum(['home', 'wallet', 'offers', 'earnings']).default('home'),
    saveToInbox: z.boolean().default(true),
    areaFilter: areaFilterSchema.optional(),
    /** ISO-8601 instant (the admin panel sends IST wall time converted to UTC). Omit to send now. */
    scheduledAt: z
      .string()
      .datetime({ offset: true })
      .transform((d) => new Date(d))
      .optional(),
  })
  .refine((v) => v.audience !== 'single_phone' || /\d{10}$/.test((v.targetPhone ?? '').replace(/\D/g, '')), {
    path: ['targetPhone'],
    message: 'Enter a 10-digit phone number',
  })
  .refine(noAreaForSinglePhone, { path: ['areaFilter'], message: 'Area targeting does not apply to a single phone' })
  .refine((v) => !(v.scheduledAt instanceof Date) || v.scheduledAt.getTime() >= Date.now() + 60_000, {
    path: ['scheduledAt'],
    message: 'Schedule at least a minute from now',
  });

export const audienceCountSchema = z
  .object({
    audience: audienceEnum,
    targetPhone: z.string().trim().max(20).optional(),
    areaFilter: areaFilterSchema.optional(),
  })
  .refine(noAreaForSinglePhone, { path: ['areaFilter'], message: 'Area targeting does not apply to a single phone' });

export const permissionsSchema = z.object({
  locationPermission: z.enum(['denied', 'whileInUse', 'always', 'unknown']).optional(),
  notificationPermission: z.enum(['granted', 'denied', 'unknown']).optional(),
});

export const adminPushSchema = z.object({
  title: z.string().min(1).max(120),
  body: z.string().min(1).max(500),
  topic: z.string().min(1).max(120).optional(),
  userId: z.string().min(8).optional(),
  userTyp: z.enum(['rider', 'pilot']).optional(),
  deepLink: z.string().max(300).optional(),
  data: z.record(z.string(), z.string()).optional(),
});
