import { createHmac } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Ride } from '../../src/modules/rides/model.js';
import { Types } from 'mongoose';
import { app } from '../helpers.js';
import { env } from '../../src/config/env.js';

export const TEST_SECRET = 'test-jwt-secret-key-32chars!!'; // same dummy value helpers.ts loads
export const OID = '64b0000000000000000000aa';

let ipCounter = 1000;
/** A fresh client IP per call so the per-IP rate limiter never interferes with a probe unless the probe is about it. */
export const nextIp = () => `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}`;

export type Res = { status: number; body: any; raw: string; headers: Record<string, any> };

export async function api(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS',
  url: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string>; ip?: string } = {},
): Promise<Res> {
  const res = await app.inject({
    method,
    url: url.startsWith('/') ? `/api/v1${url}` : url,
    remoteAddress: opts.ip ?? nextIp(),
    headers: { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.headers ?? {}) },
    ...(opts.body !== undefined ? { payload: opts.body as never } : {}),
  });
  let body: any;
  try {
    body = JSON.parse(res.body);
  } catch {
    body = undefined;
  }
  return { status: res.statusCode, body, raw: res.body, headers: res.headers as Record<string, any> };
}

export async function login(kind: 'customer' | 'pilot', phone: string) {
  const r = await api('POST', '/auth/otp/request', { body: { phone, app: kind } });
  const v = await api('POST', '/auth/otp/verify', { body: { phone, app: kind, code: r.body.data.debugCode } });
  if (v.status !== 200) throw new Error(`login failed ${v.status} ${v.raw}`);
  return { id: v.body.data.userId as string, access: v.body.data.accessToken as string, refresh: v.body.data.refreshToken as string };
}

export async function adminToken(): Promise<string> {
  const r = await api('POST', '/admin/login', { body: { email: 'ops@prila.local', password: 'adminpass' } });
  return r.body.data.accessToken as string;
}

/** The payout destination is the saved one, never the request body: a pilot needs it before any payout request. */
export async function saveUpi(token: string) {
  const r = await api('PUT', '/pilot/payout', { token, body: { method: 'upi', upiId: 'ravi.k@okaxis' } });
  if (r.status !== 200) throw new Error(`saving the payout UPI failed ${r.status} ${r.raw}`);
}

/**
 * Runs `fn` with dummy object storage switched on (helpers.ts turns storage off, so presign would stop at 503 before
 * the checks worth probing). Presigning is a local HMAC: no bucket exists and nothing leaves the machine.
 */
export async function withDummyR2(fn: () => Promise<void>) {
  const e = env();
  const before = { ...e };
  Object.assign(e, {
    R2_ACCOUNT_ID: 'dummyaccount', R2_ACCESS_KEY_ID: 'dummykey', R2_SECRET_ACCESS_KEY: 'dummysecret',
    R2_BUCKET: 'dummy-public', R2_PRIVATE_BUCKET: 'dummy-private', R2_PUBLIC_BASE_URL: 'https://cdn.invalid',
  });
  try {
    await fn();
  } finally {
    Object.assign(e, before);
  }
}

const b64 = (o: unknown) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
export function forge(payload: Record<string, unknown>, secret = TEST_SECRET, alg: 'HS256' | 'none' = 'HS256') {
  const head = b64({ alg, typ: 'JWT' });
  const body = b64(payload);
  const sig = alg === 'none' ? '' : createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}
export const now = () => Math.floor(Date.now() / 1000);

export async function seedRide(o: { riderId: string; pilotId?: string; status?: string; serviceType?: string }) {
  const pt = { type: 'Point' as const, coordinates: [79.5941, 17.9689] };
  return Ride.create({
    status: o.status ?? 'searching',
    riderId: new Types.ObjectId(o.riderId),
    ...(o.pilotId ? { pilotId: new Types.ObjectId(o.pilotId) } : {}),
    serviceType: o.serviceType ?? 'bike',
    quoteId: `q-${Math.random().toString(36).slice(2, 10)}`,
    pickup: { name: 'A', location: pt },
    drop: { name: 'B', location: { ...pt, coordinates: [79.6, 17.97] } },
    distanceM: 1000,
    durationSec: 300,
    fareTotalPaise: 5000,
  } as never);
}

// Every route registered under src/modules (routes.ts files), extracted from source so new routes are covered automatically.
export function discoverRoutes(): { method: string; path: string }[] {
  const out: { method: string; path: string }[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/routes\.ts$|dispatch[\/]index\.ts$/.test(p)) {
        const src = readFileSync(p, 'utf8');
        for (const m of src.matchAll(/\bapp\.(get|post|put|patch|delete)\(\s*['"`]([^'"`]+)['"`]/g)) {
          out.push({ method: m[1]!.toUpperCase(), path: m[2]! });
        }
      }
    }
  };
  walk(join(process.cwd(), 'src', 'modules'));
  return out;
}

/** Routes that are intentionally unauthenticated. */
export const PUBLIC = new Set([
  'GET /health',
  'GET /app/bootstrap',
  'GET /app/update-policy',
  'GET /app/zones',
  'GET /config/services',
  'GET /share/rides/:token',
  'POST /auth/otp/request',
  'POST /auth/otp/verify',
  'POST /auth/refresh',
  'POST /auth/logout', // proves itself with the refresh token in the body
  'GET /ads/active',
  'GET /public/referral-config',
  'GET /public/support-config',
  'POST /admin/login',
]);

export const fill = (path: string, v = OID) => path.replace(/:[A-Za-z]+/g, v);
export const role = (path: string): 'admin' | 'pilot' | 'rider' | 'any' =>
  path.startsWith('/admin') ? 'admin' : path.startsWith('/pilot/') ? 'pilot' : path.startsWith('/rider') || path.startsWith('/rides') ? 'rider' : 'any';
