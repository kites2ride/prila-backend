import { z } from 'zod';

/** Limits on one analytics event's free-form `props` (they are stored as-is in Mongo and shown in the admin panel). */
export const ANALYTICS_PROPS_MAX_KEYS = 30;
export const ANALYTICS_PROPS_MAX_BYTES = 4 * 1024;
/** Route-level body cap for POST /analytics/events: one event is far below this. */
export const ANALYTICS_BODY_LIMIT_BYTES = 64 * 1024;

const propsBytes = (v: unknown) => {
  try {
    return Buffer.byteLength(JSON.stringify(v) ?? '', 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

const propsSchema = z
  .record(z.string().min(1).max(64), z.unknown())
  .refine((v) => Object.keys(v).length <= ANALYTICS_PROPS_MAX_KEYS, `props can have at most ${ANALYTICS_PROPS_MAX_KEYS} keys`)
  .refine((v) => propsBytes(v) <= ANALYTICS_PROPS_MAX_BYTES, `props must be at most ${ANALYTICS_PROPS_MAX_BYTES} bytes as JSON`);

/** One event per request (no batch form). Unknown top-level keys (e.g. the apps' `app`) are stripped. */
export const trackEventSchema = z.object({
  name: z.string().min(1).max(64),
  sessionId: z.string().max(64).optional(),
  props: propsSchema.optional(),
  platform: z.enum(['android', 'ios', 'web']).optional(),
  build: z.number().int().min(0).max(1_000_000_000).optional(),
  // One screen_time slice; summed by the admin overview, so an absurd value must not skew it.
  durationSec: z.number().nonnegative().max(86_400).optional(),
});

export const analyticsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(50),
  name: z.string().optional(),
  app: z.enum(['customer', 'pilot', 'admin']).optional(),
});
