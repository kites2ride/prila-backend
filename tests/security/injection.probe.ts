import { describe, expect, it } from 'vitest';
import { setupTestApp } from '../helpers.js';
import { Pilot, Rider } from '../../src/modules/auth/model.js';
import { PUBLIC, adminToken, api, discoverRoutes, fill, login, role } from './util.js';

setupTestApp();

const OPS = [{ $ne: null }, { $gt: '' }, { $regex: '.*' }, { $where: 'sleep(1000)' }, { $in: [] }];

describe('12. NoSQL operator injection (JSON bodies)', () => {
  it('auth endpoints reject operator objects for every field', async () => {
    for (const op of OPS) {
      for (const [url, body] of [
        ['/auth/otp/request', { phone: op, app: 'customer' }],
        ['/auth/otp/request', { phone: '9600000001', app: op }],
        ['/auth/otp/verify', { phone: op, app: 'customer', code: '1234' }],
        ['/auth/otp/verify', { phone: '9600000001', app: 'customer', code: op }],
        ['/auth/refresh', { refreshToken: op }],
        ['/admin/login', { email: op, password: 'whatever1' }],
        ['/admin/login', { email: 'ops@prila.local', password: op }],
      ] as const) {
        const r = await api('POST', url, { body });
        expect(r.status, `${url} ${JSON.stringify(body)}`).toBe(400);
      }
    }
  });

  it('{"phone":{"$ne":null}} cannot log in as an existing user', async () => {
    const victim = await login('customer', '9600000002');
    const r = await api('POST', '/auth/otp/verify', { body: { phone: { $ne: null }, app: 'customer', code: '0000' } });
    expect(r.status).toBe(400);
    expect(victim.id).toBeTruthy();
  });

  it('ride, profile, KYC and admin bodies reject operator objects (400, never 5xx)', async () => {
    const rider = await login('customer', '9600000003');
    const pilot = await login('pilot', '9600000004');
    const admin = await adminToken();
    for (const op of OPS) {
      const cases: [string, string, string, unknown][] = [
        ['POST', '/rides', rider.access, { quoteId: op, idempotencyKey: 'idem-12345678' }],
        ['POST', '/rides', rider.access, { quoteId: 'quote-12345678', idempotencyKey: op }],
        ['POST', '/rides/estimate', rider.access, { serviceType: op, pickup: { lat: 1, lng: 1 }, drop: { lat: 1, lng: 1 } }],
        ['POST', '/rides/estimate', rider.access, { serviceType: 'bike', pickup: op, drop: { lat: 1, lng: 1 } }],
        ['POST', '/rides/estimate', rider.access, { serviceType: 'bike', pickup: { lat: 1, lng: 1 }, drop: { lat: 1, lng: 1 }, couponCode: op }],
        ['PATCH', '/rider/profile', rider.access, { name: op }],
        ['PATCH', '/rider/profile', rider.access, { gender: op }],
        ['PUT', '/pilot/onboarding/profile', pilot.access, { citySlug: op, vehicleType: 'bike', name: 'Abc', dob: '1990-01-01', gender: 'male' }],
        ['PUT', '/pilot/payout', pilot.access, { method: 'upi', upiId: op }],
        ['POST', '/admin/cities', admin, { name: op, slug: 'x', center: { lat: 1, lng: 1 } }],
        ['POST', '/admin/zones', admin, { name: op, cityId: op }],
        ['PUT', '/admin/fares', admin, { cityId: op, serviceType: 'bike' }],
        ['POST', '/admin/kyc/students/bulk-approve', admin, { mode: 'selected', ids: [op] }],
        ['POST', `/admin/payouts/${op && 'x'}/process`, admin, { action: op }],
        ['POST', '/admin/notifications/audience-count', admin, { audience: op }],
      ];
      for (const [m, url, token, body] of cases) {
        const r = await api(m as never, url, { token, body });
        expect(r.status, `${m} ${url} ${JSON.stringify(body)}`).toBeLessThan(500);
        expect(r.status, `${m} ${url} ${JSON.stringify(body)}`).toBeGreaterThanOrEqual(400);
      }
    }
  });

  it('query-string operators (status[$ne]=x, search[$regex]=.*) neither widen results nor 5xx', async () => {
    const admin = await adminToken();
    await Rider.create({ phone: '+919700000001', name: 'Alice' } as never);
    await Rider.create({ phone: '+919700000002', name: 'Bob' } as never);
    for (const url of [
      '/admin/riders?search[$ne]=zzz',
      '/admin/riders?search[$regex]=.*',
      '/admin/rides?status[$ne]=completed',
      '/admin/payouts?status[$ne]=paid',
      '/admin/pilots?status[$ne]=active',
      '/admin/kyc?status[$ne]=pending',
      '/admin/kyc/students?status[$ne]=none',
      '/admin/reports?status[$ne]=open',
    ]) {
      const r = await api('GET', url, { token: admin });
      expect(r.status, url).toBeLessThan(500);
    }
    // regex metacharacters in rider search are escaped, not interpreted
    const r = await api('GET', '/admin/riders?search=.*', { token: admin });
    expect(r.body.data.total).toBe(0);
  });

  it('NoSQL probe via nested JSON in profile does not write operators into the document', async () => {
    const rider = await login('customer', '9600000005');
    await api('PATCH', '/rider/profile', { token: rider.access, body: { name: { $set: { status: 'x' } } } });
    const doc = await Rider.findById(rider.id).lean();
    expect(typeof doc!.name).toBe('string');
    expect(doc!.status).toBe('active');
  });
});

describe('13. robustness fuzz: no route may answer 5xx to hostile input', () => {
  it('FINDING-PROBE: malformed ids / empty bodies / wrong-typed bodies never produce a 500', async () => {
    const routes = discoverRoutes().filter((r) => !['POST /admin/maps/usage/reset'].includes(`${r.method} ${r.path}`));
    const tokens = {
      admin: await adminToken(),
      pilot: (await login('pilot', '9600000010')).access,
      rider: (await login('customer', '9600000011')).access,
    };
    const tokenFor = (p: string) => (role(p) === 'any' ? tokens.rider : tokens[role(p) as 'admin' | 'pilot' | 'rider']);
    const bad = new Map<string, string>();
    const bodies: unknown[] = [undefined, {}, [], { $ne: null }, { id: { $ne: null }, page: 'abc', limit: -1, ids: 'x' }]; // JSON only; framework-level errors are probed separately
    for (const r of routes) {
      const isPublic = PUBLIC.has(`${r.method} ${r.path}`);
      for (const idValue of ['not-an-objectid', '000000000000000000000000']) {
        for (const body of r.method === 'GET' || r.method === 'DELETE' ? [undefined] : bodies) {
          const res = await api(r.method as never, `${fill(r.path, idValue)}?page=abc&limit=-5&cityId=zzz&status=zzz`, {
            token: isPublic ? undefined : tokenFor(r.path),
            body: body as never,
          });
          if (res.status >= 500) bad.set(`${r.method} ${r.path}`, `${res.status} ${(res.body?.error?.code ?? '')}`);
        }
      }
    }
    console.log('5xx routes:\n' + [...bad].map(([k, v]) => `  ${k} -> ${v}`).join('\n'));
    expect([...bad.keys()]).toEqual([]);
  });

  it('FINDING-PROBE: malformed JSON is 400, not 500', async () => {
    const r = await api('POST', '/auth/otp/request', { headers: { 'content-type': 'application/json' }, body: '{"phone": ' as never });
    console.log('malformed JSON ->', r.status, r.raw.slice(0, 120));
    expect(r.status).toBe(400);
  });
  it('FINDING-PROBE: unsupported content-type is 415, not 500', async () => {
    const r = await api('POST', '/auth/otp/request', { headers: { 'content-type': 'text/plain' }, body: 'phone=1' as never });
    console.log('text/plain ->', r.status, r.raw.slice(0, 120));
    expect([400, 415]).toContain(r.status);
  });
  it('FINDING-PROBE: oversized body is 413, not 500', async () => {
    const r = await api('POST', '/auth/otp/request', { body: { phone: '9600000020', app: 'customer', pad: 'x'.repeat(2_000_000) } });
    console.log('2MB body ->', r.status, r.raw.slice(0, 120));
    expect(r.status).toBe(413);
  });
});

describe('14. headers, CORS, leakage', () => {
  it('helmet security headers are present and x-powered-by is absent', async () => {
    const r = await api('GET', '/health');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['strict-transport-security']).toBeTruthy();
    expect(r.headers['x-frame-options']).toBeTruthy();
    expect(r.headers['content-security-policy']).toBeTruthy();
    expect(r.headers['referrer-policy']).toBeTruthy();
    expect(r.headers['x-powered-by']).toBeUndefined();
  });

  it('FINDING-PROBE: authenticated / token-bearing responses are not cacheable', async () => {
    const rider = await login('customer', '9600000030');
    const me = await api('GET', '/rider/me', { token: rider.access });
    const otp = await api('POST', '/auth/otp/request', { body: { phone: '9600000031', app: 'customer' } });
    for (const r of [me, otp]) expect(String(r.headers['cache-control'] ?? '')).toMatch(/no-store/);
  });

  it('CORS: unknown and null origins get no allow-origin; the configured origin is echoed exactly; no wildcard with credentials', async () => {
    const pre = (origin: string) =>
      api('OPTIONS', '/admin/login', { headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' } });
    for (const o of ['https://evil.example', 'null', 'http://localhost:5173.evil.example', 'http://localhost:5174']) {
      const r = await pre(o);
      expect(r.headers['access-control-allow-origin'], o).toBeUndefined();
    }
    const good = await pre('http://localhost:5173');
    expect(good.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(good.headers['access-control-allow-origin']).not.toBe('*');
    const simple = await api('GET', '/health', { headers: { origin: 'https://evil.example' } });
    expect(simple.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('error responses never include stack traces, file paths or Mongo internals', async () => {
    const admin = await adminToken();
    const bodies: string[] = [];
    for (const [m, u, t] of [
      ['GET', '/rides/not-an-id', (await login('customer', '9600000032')).access],
      ['GET', '/admin/kyc/not-an-id', admin],
      ['GET', '/admin/rides/zzz', admin],
      ['POST', '/admin/payouts/zzz/process', admin],
      ['GET', '/does-not-exist', undefined],
    ] as const) {
      bodies.push((await api(m as never, u, { token: t as string | undefined, body: m === 'POST' ? { action: 'pay' } : undefined })).raw);
    }
    const all = bodies.join('\n');
    expect(all).not.toMatch(/\bat\s+\S+\s+\(|node_modules|\.ts:\d+|stack|MongoServerError|Cast to ObjectId|E11000/i);
  });

  it('secrets never appear in API responses: bank account numbers, encrypted blobs, password hashes, ride PINs, JWT secret', async () => {
    const pilot = await login('pilot', '9600000033');
    const admin = await adminToken();
    const ACC = '123456789012';
    const put = await api('PUT', '/pilot/payout', { token: pilot.access, body: { method: 'bank', holderName: 'Test Pilot', accountNumber: ACC, confirmAccountNumber: ACC, ifsc: 'SBIN0001234' } });
    expect(put.status).toBe(200);
    const stored = await Pilot.findById(pilot.id).lean();
    expect(stored!.payout!.accountEnc).toMatch(/^v1\./);
    expect(JSON.stringify(stored)).not.toContain(ACC); // ciphertext at rest

    const rider = await login('customer', '9600000034');
    const urls: [string, string][] = [
      [pilot.access, '/pilot/payout'], [pilot.access, '/pilot/kyc'], [pilot.access, '/pilot/wallet'],
      [admin, `/admin/kyc/${pilot.id}`], [admin, '/admin/pilots'], [admin, `/admin/pilots/${pilot.id}/wallet`],
      [admin, '/admin/riders'], [rider.access, '/rider/me'], [admin, '/admin/overview?from=2026-01-01&to=2026-12-31'],
    ];
    const all = [put.raw];
    for (const [t, u] of urls) all.push((await api('GET', u, { token: t })).raw);
    const blob = all.join('\n');
    expect(blob).not.toContain(ACC);
    for (const forbidden of ['accountEnc', 'v1.', 'scrypt$', 'adminpass', 'ridePin', 'codeHash', 'test-jwt-secret', 'passwordHash']) {
      expect(blob, forbidden).not.toContain(forbidden);
    }
    expect(blob).toContain('9012'); // last-4 is the only account data returned
  });

  it('DEMO_OTP_AUTOFILL is off unless explicitly enabled (secure default)', async () => {
    const { env } = await import('../../src/config/env.js');
    expect(env().DEMO_OTP_AUTOFILL).toBe(false);
    const { loadEnv, resetEnvCache } = await import('../../src/config/env.js');
    const base = { ...process.env, NODE_ENV: 'test', MONGODB_URI: 'mongodb://x', JWT_SECRET: 'x'.repeat(20), ADMIN_LOGINS: '{"a@b.c":"secret1"}' };
    try {
      expect(loadEnv({ ...base, DEMO_OTP_AUTOFILL: undefined }).DEMO_OTP_AUTOFILL).toBe(false);
      expect(loadEnv({ ...base, DEMO_OTP_AUTOFILL: 'false' }).DEMO_OTP_AUTOFILL).toBe(false);
      expect(loadEnv({ ...base, DEMO_OTP_AUTOFILL: 'true' }).DEMO_OTP_AUTOFILL).toBe(true);
    } finally {
      resetEnvCache();
    }
  });
});
