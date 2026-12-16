import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';
import { isHashed } from '../lib/password.js';

loadDotenv();

const adminLoginsSchema = z
  .string()
  .transform((raw, ctx) => {
    try {
      const parsed: unknown = JSON.parse(raw);
      const map = z.record(z.string(), z.string().min(6)).parse(parsed);
      if (Object.keys(map).length === 0) {
        ctx.addIssue({ code: 'custom', message: 'ADMIN_LOGINS must have at least one entry' });
        return z.NEVER;
      }
      return map;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'ADMIN_LOGINS must be valid JSON object' });
      return z.NEVER;
    }
  });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  HOST: z.string().default('0.0.0.0'),
  /** A pilot may mark "arrived" only within this many metres of the pickup point. */
  PICKUP_ARRIVAL_GEOFENCE_METERS: z.coerce.number().int().min(10).max(5000).default(150),
  LOG_LEVEL: z.string().default('info'),
  MONGODB_URI: z.string().min(1),
  JWT_SECRET: z.string().min(16),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_TTL: z.string().default('30d'),
  JWT_ADMIN_TTL: z.string().default('8h'),
  ADMIN_LOGINS: adminLoginsSchema,
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173')
    .transform((s) =>
      s
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    ),
  ALLOW_OTP_DEBUG: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  /**
   * TEMPORARY demo switch (business review, SMS not configured yet).
   * OFF unless explicitly set to 'true'/'1' (secure by default). When on, the OTP is returned in the
   * request response so the app autofills it: anyone can then log in as any phone number. Never enable in
   * production once SMS is live.
   */
  DEMO_OTP_AUTOFILL: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  /**
   * TEMPORARY demo switch (SMS/DLT not set up yet): when on, verify-otp accepts ANY code for any phone number.
   * OFF unless explicitly set to 'true'/'1'. Turn it off as soon as SMS is live.
   */
  DEMO_OTP_ANY_CODE: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  /**
   * Reverse proxies whose X-Forwarded-For header is believed: comma-separated IPs / CIDRs / keywords
   * (loopback, linklocal, uniquelocal). Anything else connecting directly cannot spoof its IP, which the
   * rate limiter relies on. Default covers a proxy on the same host or on a private (Docker/VPC) network.
   * Set it to your proxy's exact IP/CIDR in production.
   */
  TRUST_PROXY_IPS: z
    .string()
    .default('loopback,uniquelocal')
    .transform((s) =>
      s
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    ),
  /** Local dev only: also pick up a *firebase-adminsdk*.json lying in the working directory. Off by default. */
  FCM_LOCAL_DISCOVERY: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  SMS_PROVIDER: z.string().optional().default(''),
  SMS_API_KEY: z.string().optional().default(''),
  SMS_SENDER_ID: z.string().optional().default(''),
  SMS_TEMPLATE_OTP: z.string().optional().default(''),
  R2_ACCOUNT_ID: z.string().optional().default(''),
  R2_ACCESS_KEY_ID: z.string().optional().default(''),
  R2_SECRET_ACCESS_KEY: z.string().optional().default(''),
  R2_BUCKET: z.string().optional().default(''),
  R2_PUBLIC_BASE_URL: z.string().optional().default(''),
  /** Local upload fallback (used when R2 is not configured): directory + public origin for returned URLs. */
  UPLOADS_DIR: z.string().optional().default('uploads'),
  PUBLIC_BASE_URL: z.string().optional().default(''),
  FIREBASE_SERVICE_ACCOUNT_PATH: z.string().optional().default(''),
  /** The service-account JSON itself (raw or base64): for hosts that inject secrets as env vars, no file needed. */
  FIREBASE_SERVICE_ACCOUNT_JSON: z.string().optional().default(''),
  /** 'true' once the pilot app ships the background ride-alert handler: offers become data-only pushes. */
  PUSH_DATA_ONLY_RIDE_OFFERS: z.string().optional().default('false'),
  /** Server-only Google key (Places New, Routes, Geocoding). Empty = maps disabled, haversine fallback. */
  GOOGLE_MAPS_SERVER_KEY: z.string().optional().default(''),
  /** First-run seed for the SupportConfig singleton (admin edits it afterwards). */
  SUPPORT_PHONE: z.string().optional().default(''),
  SUPPORT_WHATSAPP: z.string().optional().default(''),
  /** base64 of 32 random bytes (`openssl rand -base64 32`). Encrypts pilot bank account numbers (AES-256-GCM). */
  PAYOUT_ENC_KEY: z.string().optional().default(''),
  /** Referral rules (trips, rewards, coupon %, validity) live in the ReferralSettings document, edited in the admin panel. */
  /** Store / landing links used in share messages (`?ref=<CODE>` is appended). Placeholders until the apps are published. */
  PILOT_APP_DOWNLOAD_URL: z.string().url().default('https://prila.example.com/pilot'),
  CUSTOMER_APP_DOWNLOAD_URL: z.string().url().default('https://prila.example.com/app'),
}).superRefine((e, ctx) => {
  if (e.NODE_ENV !== 'production') return;
  // No fallback secret: production must not boot without a real 32-byte bank-encryption key.
  if (Buffer.from(e.PAYOUT_ENC_KEY, 'base64').length !== 32) {
    ctx.addIssue({ code: 'custom', path: ['PAYOUT_ENC_KEY'], message: 'PAYOUT_ENC_KEY must be base64 of 32 bytes in production' });
  }
  // Production admin passwords must be scrypt hashes (npm run hash-password). Plaintext is dev/test only.
  if (Object.values(e.ADMIN_LOGINS).some((v) => !isHashed(v))) {
    ctx.addIssue({
      code: 'custom',
      path: ['ADMIN_LOGINS'],
      message: 'In production every ADMIN_LOGINS value must be a hash from `npm run hash-password`',
    });
  }
});

export type Env = z.infer<typeof envSchema>;

let cached: Env | null = null;

export function loadEnv(overrides?: Record<string, string | undefined>): Env {
  const source = { ...process.env, ...overrides };
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${msg}`);
  }
  cached = parsed.data;
  return cached;
}

/** Pre-deploy check: names the failing variables without ever echoing their values (built-in zod messages can). */
export function validateEnvSafe(source: Record<string, string | undefined> = process.env): string[] {
  const parsed = envSchema.safeParse(source);
  if (parsed.success) return [];
  return parsed.error.issues.map((i) => {
    const name = i.path.join('.') || '(env)';
    return i.code === 'custom' ? `${name}: ${i.message}` : `${name}: missing or wrong format (${i.code})`;
  });
}

export function env(): Env {
  if (!cached) return loadEnv();
  return cached;
}

export function resetEnvCache(): void {
  cached = null;
}
