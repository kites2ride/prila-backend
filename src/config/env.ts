import { config as loadDotenv } from 'dotenv';
import { createHmac } from 'node:crypto';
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

const WEAK_SECRETS = new Set(['change-me-to-a-long-random-string', 'secret', 'changeme', 'dev-secret']);

/** Why a production secret is unacceptable, or null when fine. Never echoes the value. */
function weakSecretReason(v: string): string | null {
  if (v.length < 32) return 'must be at least 32 characters';
  const l = v.trim().toLowerCase();
  if (WEAK_SECRETS.has(l) || l.startsWith('change-me') || l.startsWith('changeme')) return 'is a known placeholder value';
  return null;
}

/** Global OTP bypass switches: any of them `true` with NODE_ENV=production fails startup (and the Jenkins check-env). */
export const PROD_FORBIDDEN_OTP_FLAGS = ['ALLOW_OTP_DEBUG', 'DEMO_OTP_AUTOFILL', 'DEMO_OTP_ANY_CODE', 'DEMO_ALWAYS_RETURN_OTP'] as const;

function deriveDevSecret(base: string, label: string): string {
  return createHmac('sha256', base).update(label).digest('hex');
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  HOST: z.string().default('0.0.0.0'),
  /** A pilot may mark "arrived" only within this many metres of the pickup point (paid waiting starts there). Never above 150. */
  PICKUP_ARRIVAL_GEOFENCE_METERS: z.coerce.number().int().min(10).max(150).default(150),
  /** Ride sweeper: auto-cancel an assigned / arriving / arrived ride after this many minutes with no ride update and no pilot GPS. */
  STALE_PRE_PICKUP_MINUTES: z.coerce.number().int().min(10).max(1440).default(25),
  /** Ride sweeper: auto-cancel a started (in_progress) trip after this many minutes with no ride update and no pilot GPS. */
  STALE_IN_PROGRESS_MINUTES: z.coerce.number().int().min(60).max(1440).default(180),
  LOG_LEVEL: z.string().default('info'),
  /** UPI / online ride payment. OFF until a signed payment-gateway webhook can mark rides paid server-side. */
  UPI_PAYMENTS_ENABLED: z.string().optional().transform((v) => v === 'true' || v === '1'),
  MONGODB_URI: z.string().min(1),
  JWT_SECRET: z.string().min(16),
  /** Signs public ride-share links. Own secret so a share-link leak/forgery can never touch JWTs. Required (>=32, distinct) in production. */
  SHARE_TOKEN_SECRET: z.string().optional().default(''),
  /** Signs fare quotes. Same rules as SHARE_TOKEN_SECRET. */
  QUOTE_TOKEN_SECRET: z.string().optional().default(''),
  /** Optional dedicated key for ride-start PIN hashes (HMAC). Unset: derived from JWT_SECRET with domain separation. */
  RIDE_PIN_HMAC_KEY: z.string().optional().default(''),
  /**
   * HMAC key for the deleted-account phone history (`HMAC-SHA256(+91XXXXXXXXXX, pepper)`; raw phones are never stored there).
   * Required (>=32, distinct from JWT_SECRET) in production. NEVER rotate it: every deleted-number lockout and one-time
   * restore count is keyed by it, and a new pepper silently forgets them all.
   */
  PHONE_HISTORY_PEPPER: z.string().optional().default(''),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_TTL: z.string().default('30d'),
  JWT_ADMIN_TTL: z.string().default('8h'),
  /** true = reject tokens without iss/aud claims (issued before the hardening). Flip once old refresh tokens have expired. */
  JWT_REQUIRE_CLAIMS: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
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
   * Retired global bypass (no longer read by any code). Still parsed so a stale `true` left in a production .env
   * fails boot loudly instead of silently doing nothing.
   */
  DEMO_ALWAYS_RETURN_OTP: z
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
  /** OTP SMS transport. 'console' = no HTTP call (dev/test, logs only outside production); 'msg91' = MSG91 Flow API. */
  SMS_PROVIDER: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(['console', 'msg91']).default('console')),
  MSG91_FLOW_URL: z.string().url().default('https://control.msg91.com/api/v5/flow'),
  /** Required when SMS_PROVIDER=msg91. Server-side secret: never logged, never sent to the apps. */
  MSG91_AUTH_KEY: z.string().optional().default(''),
  /** DLT-approved Flow template id; its variable is literally `number` (the OTP, OTP_LENGTH digits). Required when SMS_PROVIDER=msg91. */
  MSG91_TEMPLATE_ID: z.string().optional().default(''),
  /**
   * Second DLT-approved Flow template: the SMS that alerts ops (admin "SOS alert phone") when somebody presses SOS.
   * Variables `role` and `phone`. Empty = no SOS SMS (an error is logged on every SOS).
   */
  MSG91_SOS_TEMPLATE_ID: z.string().optional().default(''),
  /**
   * Explicit QA / Play-Store-review allowlist: these numbers (comma list) skip SMS and always get DEMO_OTP_CODE.
   * Real numbers are never affected.
   */
  DEMO_OTP_PHONES: z
    .string()
    .optional()
    .default('')
    .transform((s) =>
      s
        .split(',')
        .map((o) => o.replace(/\D/g, ''))
        .filter(Boolean)
        .map((d) => (d.length === 10 ? `+91${d}` : `+${d}`)),
    ),
  /** Fixed code for DEMO_OTP_PHONES only. Must have exactly OTP_LENGTH digits. */
  DEMO_OTP_CODE: z.string().optional().default(''),
  /**
   * Digits in the login OTP: 4 (business decision). 6 is possible, but only once every app build in use reads
   * `codeLength` (older builds have a fixed 4-box screen). The ride-start PIN is separate and always 4 digits.
   */
  OTP_LENGTH: z.coerce.number().int().refine((n) => n === 4 || n === 6, 'OTP_LENGTH must be 4 or 6').default(4),
  /** Minimum seconds between OTP requests for the same phone (matches the app's resend timer). 0 disables (tests only). */
  OTP_RESEND_COOLDOWN_SEC: z.coerce.number().int().min(0).max(600).default(30),
  /**
   * Max OTP codes sent per client IP (IPv6: per /64) per hour. This is the main SMS-pumping guard now that the global
   * cap only alerts. Indian mobile carriers put many users behind one shared (CGNAT) IPv4: raise it if real people are
   * refused with OTP_RATE_LIMITED.
   */
  OTP_IP_MAX_PER_HOUR: z.coerce.number().int().min(1).max(1000000).default(150),
  /** Max OTP codes per phone per app per hour (resend window). */
  OTP_MAX_REQUESTS_PER_HOUR: z.coerce.number().int().min(1).max(1000).default(5),
  /**
   * Rolling 24h cap on OTP codes sent per phone (both apps). Never reset by a resend. Past it the phone still gets one
   * code per hour, so nobody can burn a victim's codes and lock them out for the day. 0 = off.
   */
  OTP_MAX_SENDS_PER_DAY: z.coerce.number().int().min(0).max(1000000).default(10),
  /**
   * Wrong OTP guesses per phone (both apps, within 24h) before a cooldown of OTP_FAIL_LOCK_MINUTES; during it
   * verify/request return 429 OTP_LOCKED, even for the correct code. A successful login resets the count. 0 = off (not
   * recommended: the per-code 5-guess limit alone is reset by every resend).
   */
  OTP_MAX_FAILED_PER_DAY: z.coerce.number().int().min(0).max(1000000).default(10),
  /** Length of that cooldown. Short on purpose: a long one lets an attacker keep a victim out of their account. */
  OTP_FAIL_LOCK_MINUTES: z.coerce.number().int().min(1).max(60).default(30),
  /**
   * ALERT threshold for OTP SMS sent through MSG91 per IST calendar day, across all phones and instances. At the
   * threshold (and every further 10% of it) an error-level `otp_global_sms_alert` is logged. It never blocks a login.
   * Allowlisted DEMO_OTP_PHONES never count. 0 = off.
   */
  OTP_GLOBAL_MAX_PER_DAY: z.coerce.number().int().min(0).max(100000000).default(500),
  /** Max byte size of a presigned upload (signed into the URL as Content-Length). */
  UPLOAD_MAX_BYTES: z.coerce.number().int().min(1024).max(100 * 1024 * 1024).default(5 * 1024 * 1024),
  R2_ACCOUNT_ID: z.string().optional().default(''),
  R2_ACCESS_KEY_ID: z.string().optional().default(''),
  R2_SECRET_ACCESS_KEY: z.string().optional().default(''),
  R2_BUCKET: z.string().optional().default(''),
  /** PRIVATE bucket (no public access / no custom domain) for KYC + student-ID uploads. Required in production when R2 is used and must differ from R2_BUCKET. */
  R2_PRIVATE_BUCKET: z.string().optional().default(''),
  /**
   * `sizeBytes` is mandatory on every presigned upload (default ON: current customer + pilot apps send it).
   * Set to `false` only as a temporary escape hatch for very old app builds; unsized URLs then have no size cap.
   */
  UPLOAD_REQUIRE_SIZE: z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? true : v === 'true' || v === '1')),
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
  /** First-run seed for the customer support email (account-restore requests, Help). Admin can change it afterwards. */
  SUPPORT_EMAIL: z.string().trim().email().or(z.literal('')).default('support@prila.in'),
  /** base64 of 32 random bytes (`openssl rand -base64 32`). Encrypts pilot bank account numbers (AES-256-GCM). */
  PAYOUT_ENC_KEY: z.string().optional().default(''),
  /** Referral rules (trips, rewards, coupon %, validity) live in the ReferralSettings document, edited in the admin panel. */
  /** Store / landing links used in share messages (`?ref=<CODE>` is appended). Placeholders until the apps are published. */
  PILOT_APP_DOWNLOAD_URL: z.string().url().default('https://prila.example.com/pilot'),
  CUSTOMER_APP_DOWNLOAD_URL: z.string().url().default('https://prila.example.com/app'),
}).superRefine((e, ctx) => {
  if (e.SMS_PROVIDER === 'msg91') {
    for (const name of ['MSG91_AUTH_KEY', 'MSG91_TEMPLATE_ID'] as const) {
      if (!e[name].trim()) ctx.addIssue({ code: 'custom', path: [name], message: `${name} is required when SMS_PROVIDER=msg91` });
    }
  }
  if (e.DEMO_OTP_PHONES.length > 0 && !(/^\d+$/.test(e.DEMO_OTP_CODE) && e.DEMO_OTP_CODE.length === e.OTP_LENGTH)) {
    ctx.addIssue({ code: 'custom', path: ['DEMO_OTP_CODE'], message: `DEMO_OTP_CODE must be exactly ${e.OTP_LENGTH} digits (OTP_LENGTH) when DEMO_OTP_PHONES is set` });
  }
  if (e.NODE_ENV !== 'production') return;
  // Global OTP bypasses let anyone log in as anyone. They are ignored in production code paths, but a prod env that
  // sets one is a misconfiguration: refuse to boot. The narrow DEMO_OTP_PHONES allowlist is still allowed (warned).
  for (const name of PROD_FORBIDDEN_OTP_FLAGS) {
    if (e[name]) {
      ctx.addIssue({ code: 'custom', path: [name], message: `${name} must not be true in production (global OTP bypass)` });
    }
  }
  const weak = weakSecretReason(e.JWT_SECRET);
  if (weak) ctx.addIssue({ code: 'custom', path: ['JWT_SECRET'], message: `JWT_SECRET ${weak} in production` });
  for (const name of ['SHARE_TOKEN_SECRET', 'QUOTE_TOKEN_SECRET'] as const) {
    const v = e[name];
    if (v.length < 32) {
      ctx.addIssue({ code: 'custom', path: [name], message: `${name} must be set to at least 32 characters in production` });
    } else if (weakSecretReason(v)) {
      ctx.addIssue({ code: 'custom', path: [name], message: `${name} ${weakSecretReason(v)} in production` });
    } else if (v === e.JWT_SECRET) {
      ctx.addIssue({ code: 'custom', path: [name], message: `${name} must differ from JWT_SECRET` });
    }
  }
  {
    const v = e.PHONE_HISTORY_PEPPER;
    if (v.length < 32) {
      ctx.addIssue({ code: 'custom', path: ['PHONE_HISTORY_PEPPER'], message: 'PHONE_HISTORY_PEPPER must be set to at least 32 characters in production' });
    } else if (weakSecretReason(v)) {
      ctx.addIssue({ code: 'custom', path: ['PHONE_HISTORY_PEPPER'], message: `PHONE_HISTORY_PEPPER ${weakSecretReason(v)} in production` });
    } else if (v === e.JWT_SECRET) {
      ctx.addIssue({ code: 'custom', path: ['PHONE_HISTORY_PEPPER'], message: 'PHONE_HISTORY_PEPPER must differ from JWT_SECRET' });
    }
  }
  if (e.SHARE_TOKEN_SECRET && e.SHARE_TOKEN_SECRET === e.QUOTE_TOKEN_SECRET) {
    ctx.addIssue({ code: 'custom', path: ['QUOTE_TOKEN_SECRET'], message: 'QUOTE_TOKEN_SECRET must differ from SHARE_TOKEN_SECRET' });
  }
  const r2Used = Boolean(e.R2_ACCOUNT_ID && e.R2_ACCESS_KEY_ID && e.R2_SECRET_ACCESS_KEY && e.R2_BUCKET);
  if (r2Used) {
    if (!e.R2_PRIVATE_BUCKET) {
      ctx.addIssue({ code: 'custom', path: ['R2_PRIVATE_BUCKET'], message: 'R2_PRIVATE_BUCKET is required in production when R2 is configured (KYC / student IDs must not live in the public bucket)' });
    } else if (e.R2_PRIVATE_BUCKET === e.R2_BUCKET) {
      ctx.addIssue({ code: 'custom', path: ['R2_PRIVATE_BUCKET'], message: 'R2_PRIVATE_BUCKET must differ from R2_BUCKET' });
    }
  }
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
}).transform((e) => ({
  ...e,
  // Outside production: deterministic, domain-separated dev fallbacks (never the raw JWT secret).
  SHARE_TOKEN_SECRET: e.SHARE_TOKEN_SECRET || deriveDevSecret(e.JWT_SECRET, 'prila:share-token:v1'),
  QUOTE_TOKEN_SECRET: e.QUOTE_TOKEN_SECRET || deriveDevSecret(e.JWT_SECRET, 'prila:quote-token:v1'),
  PHONE_HISTORY_PEPPER: e.PHONE_HISTORY_PEPPER || deriveDevSecret(e.JWT_SECRET, 'prila:phone-history:v1'),
  R2_PRIVATE_BUCKET: e.R2_PRIVATE_BUCKET || e.R2_BUCKET,
}));

export type Env = z.infer<typeof envSchema>;

let cached: Env | null = null;

export function loadEnv(overrides?: Record<string, string | undefined>): Env {
  const source = { ...process.env, ...overrides };
  const parsed = envSchema.safeParse(source);
  if (parsed.success && parsed.data.NODE_ENV === 'production' && parsed.data.SMS_PROVIDER !== 'msg91') {
    console.warn('[env] WARNING: NODE_ENV=production but SMS_PROVIDER is not "msg91": real users will NOT receive OTP SMS.');
  }
  if (parsed.success && parsed.data.NODE_ENV === 'production' && parsed.data.DEMO_OTP_PHONES.length > 0) {
    // Count only: never log the numbers or the code.
    console.warn(`[env] WARNING: DEMO_OTP_PHONES allowlist is active in production (${parsed.data.DEMO_OTP_PHONES.length} number(s) use a fixed OTP). Remove after store review.`);
  }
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

/**
 * Deploy gate (scripts/check-env.ts): the production rules above PLUS "this really is production". Without this, a server
 * .env with NODE_ENV missing or `development` skipped every production rule, OTP bypass flags included.
 */
export function deployProblems(source: Record<string, string | undefined> = process.env): string[] {
  const problems: string[] = [];
  if (source.NODE_ENV !== 'production') {
    problems.push(`NODE_ENV: must be exactly "production" (it is ${source.NODE_ENV ? `"${source.NODE_ENV}"` : 'not set'})`);
  }
  // Judged by the production rules whatever NODE_ENV says, so everything wrong is listed at once.
  return [...problems, ...validateEnvSafe({ ...source, NODE_ENV: 'production' })];
}

export function env(): Env {
  if (!cached) return loadEnv();
  return cached;
}

export function resetEnvCache(): void {
  cached = null;
}
