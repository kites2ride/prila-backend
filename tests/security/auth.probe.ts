import { describe, expect, it } from 'vitest';
import { setupTestApp } from '../helpers.js';
import { AdminLoginAttempt } from '../../src/modules/auth/adminLockout.js';
import { Pilot, Rider } from '../../src/modules/auth/model.js';
import { PUBLIC, adminToken, api, discoverRoutes, fill, forge, login, now, role, TEST_SECRET } from './util.js';

setupTestApp();

describe('1. auth guards & role separation', () => {
  const routes = discoverRoutes().filter((r) => !PUBLIC.has(`${r.method} ${r.path}`));

  it('route discovery found the API surface', () => {
    expect(routes.length).toBeGreaterThan(100);
  });

  it('every non-public route rejects a missing token with 401', async () => {
    const bad: string[] = [];
    for (const r of routes) {
      const res = await api(r.method as never, fill(r.path));
      if (res.status !== 401) bad.push(`${r.method} ${r.path} -> ${res.status}`);
    }
    expect(bad).toEqual([]);
  });

  it('every /admin/* route rejects rider and pilot tokens with 403', async () => {
    const rider = await login('customer', '9100000001');
    const pilot = await login('pilot', '9100000002');
    const bad: string[] = [];
    for (const r of routes.filter((x) => role(x.path) === 'admin')) {
      for (const [who, t] of [['rider', rider.access], ['pilot', pilot.access]] as const) {
        const res = await api(r.method as never, fill(r.path), { token: t });
        if (res.status !== 403) bad.push(`${who} ${r.method} ${r.path} -> ${res.status}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('every /pilot/* route rejects rider and admin tokens; every /rider|/rides route rejects pilot and admin tokens', async () => {
    const rider = await login('customer', '9100000003');
    const pilot = await login('pilot', '9100000004');
    const admin = await adminToken();
    const bad: string[] = [];
    for (const r of routes) {
      const want = role(r.path);
      if (want === 'pilot') {
        for (const [who, t] of [['rider', rider.access], ['admin', admin]] as const) {
          const res = await api(r.method as never, fill(r.path), { token: t });
          if (res.status !== 403) bad.push(`${who} ${r.method} ${r.path} -> ${res.status}`);
        }
      } else if (want === 'rider') {
        for (const [who, t] of [['pilot', pilot.access], ['admin', admin]] as const) {
          const res = await api(r.method as never, fill(r.path), { token: t });
          if (res.status !== 403) bad.push(`${who} ${r.method} ${r.path} -> ${res.status}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});

describe('2. forged / tampered / expired JWTs', () => {
  const target = '/admin/overview';
  it('rejects a token signed with the wrong secret', async () => {
    const t = forge({ sub: 'x', typ: 'admin', iat: now(), exp: now() + 600 }, 'attacker-secret-attacker-secret-1');
    expect((await api('GET', target, { token: t })).status).toBe(401);
  });
  it('rejects alg=none', async () => {
    const t = forge({ sub: 'x', typ: 'admin', iat: now(), exp: now() + 600 }, '', 'none');
    expect((await api('GET', target, { token: t })).status).toBe(401);
  });
  it('rejects an expired token (correct signature)', async () => {
    const t = forge({ sub: 'ops@prila.local', typ: 'admin', iat: now() - 7200, exp: now() - 3600 });
    expect((await api('GET', target, { token: t })).status).toBe(401);
  });
  it('rejects a rider token whose typ claim was edited to admin (signature no longer valid)', async () => {
    const rider = await login('customer', '9100000010');
    const [h, , s] = rider.access.split('.');
    const p = Buffer.from(JSON.stringify({ sub: rider.id, typ: 'admin', iat: now(), exp: now() + 600 })).toString('base64url');
    expect((await api('GET', target, { token: `${h}.${p}.${s}` })).status).toBe(401);
  });
  it('rejects an unknown typ even when correctly signed', async () => {
    const t = forge({ sub: 'x', typ: 'superuser', iat: now(), exp: now() + 600 });
    for (const url of ['/admin/overview', '/rider/me', '/pilot/wallet']) {
      expect([401, 403]).toContain((await api('GET', url, { token: t })).status);
    }
  });
  it('FINDING-PROBE: a 30-day refresh token must NOT work as an access token', async () => {
    const rider = await login('customer', '9100000011');
    const res = await api('GET', '/rider/me', { token: rider.refresh });
    expect(res.status).toBe(401);
  });
  it('a used refresh token cannot be replayed once its successor is in use', async () => {
    const rider = await login('customer', '9100000012');
    const next = await api('POST', '/auth/refresh', { body: { refreshToken: rider.refresh } });
    expect(next.status).toBe(200);
    expect((await api('POST', '/auth/refresh', { body: { refreshToken: next.body.data.refreshToken } })).status).toBe(200);
    expect((await api('POST', '/auth/refresh', { body: { refreshToken: rider.refresh } })).status).toBe(401);
  });
  it('an access token cannot be used to refresh', async () => {
    const rider = await login('customer', '9100000013');
    expect((await api('POST', '/auth/refresh', { body: { refreshToken: rider.access } })).status).toBe(401);
  });
  it('an admin token cannot be used to refresh into a rider session', async () => {
    const a = await adminToken();
    expect((await api('POST', '/auth/refresh', { body: { refreshToken: a } })).status).toBe(401);
  });
});

describe('3. account suspension is enforced on live sessions', () => {
  it('FINDING-PROBE: a suspended rider cannot mint new tokens with their refresh token', async () => {
    const rider = await login('customer', '9100000020');
    await Rider.updateOne({ _id: rider.id }, { $set: { status: 'suspended' } });
    const res = await api('POST', '/auth/refresh', { body: { refreshToken: rider.refresh } });
    expect([401, 403]).toContain(res.status);
  });
  it('FINDING-PROBE: a suspended pilot cannot mint new tokens with their refresh token', async () => {
    const pilot = await login('pilot', '9100000021');
    await Pilot.updateOne({ _id: pilot.id }, { $set: { status: 'suspended' } });
    const res = await api('POST', '/auth/refresh', { body: { refreshToken: pilot.refresh } });
    expect([401, 403]).toContain(res.status);
  });
  it('FINDING-PROBE: a suspended rider\'s still-valid access token stops working', async () => {
    const rider = await login('customer', '9100000022');
    await Rider.updateOne({ _id: rider.id }, { $set: { status: 'suspended' } });
    const res = await api('GET', '/rider/me', { token: rider.access });
    expect([401, 403]).toContain(res.status);
  });
  it('FINDING-PROBE: a suspended pilot\'s still-valid access token stops working', async () => {
    const pilot = await login('pilot', '9100000023');
    await Pilot.updateOne({ _id: pilot.id }, { $set: { status: 'suspended' } });
    const res = await api('GET', '/pilot/wallet', { token: pilot.access });
    expect([401, 403]).toContain(res.status);
  });
  it('a suspended account cannot log in with a fresh OTP', async () => {
    const rider = await login('customer', '9100000024');
    await Rider.updateOne({ _id: rider.id }, { $set: { status: 'suspended' } });
    const r = await api('POST', '/auth/otp/request', { body: { phone: '9100000024', app: 'customer' } });
    const v = await api('POST', '/auth/otp/verify', { body: { phone: '9100000024', app: 'customer', code: r.body.data.debugCode } });
    expect(v.status).toBe(403);
  });
});

describe('4. OTP, admin-login brute force & rate limiting', () => {
  it('OTP request in this config does not need to leak the code: debugCode is only present when a debug flag is on', async () => {
    // The harness turns ALLOW_OTP_DEBUG on, so this documents the switch rather than the production state.
    const r = await api('POST', '/auth/otp/request', { body: { phone: '9100000030', app: 'customer' } });
    expect(r.body.data).toHaveProperty('debugCode');
  });

  it('sequential: the 6th guess is locked out after 5 wrong ones', async () => {
    const r = await api('POST', '/auth/otp/request', { body: { phone: '9100000031', app: 'customer' } });
    const real = r.body.data.debugCode as string;
    const wrong = real === '1111' ? '2222' : '1111';
    for (let i = 0; i < 5; i++) await api('POST', '/auth/otp/verify', { body: { phone: '9100000031', app: 'customer', code: wrong } });
    const v = await api('POST', '/auth/otp/verify', { body: { phone: '9100000031', app: 'customer', code: real } });
    expect(v.status).toBe(429);
  });

  it('FINDING-PROBE: 40 parallel guesses cannot beat the 5-attempt limit (attempt counter race)', async () => {
    const r = await api('POST', '/auth/otp/request', { body: { phone: '9100000032', app: 'customer' } });
    const real = Number(r.body.data.debugCode);
    // guess window contains the real code at position 35, i.e. after >5 wrong tries.
    const guesses = Array.from({ length: 40 }, (_, i) => String(real - 34 + i).padStart(4, '0'));
    const results = await Promise.all(
      guesses.map((code) => api('POST', '/auth/otp/verify', { body: { phone: '9100000032', app: 'customer', code } })),
    );
    expect(results.some((x) => x.status === 200)).toBe(false);
  });

  it('FINDING-PROBE: re-requesting an OTP must not reset the attempt budget (per-phone throttle)', async () => {
    let throttled = 0;
    for (let i = 0; i < 30; i++) {
      const r = await api('POST', '/auth/otp/request', { body: { phone: '9100000033', app: 'customer' } }); // new IP each time
      if (r.status === 429) throttled++;
    }
    expect(throttled).toBeGreaterThan(0);
  });

  const attempts = async (n: number, ip: string, spoof: boolean) => {
    const codes: number[] = [];
    for (let i = 0; i < n; i++) {
      codes.push(
        (await api('POST', '/admin/login', {
          ip,
          headers: spoof ? { 'x-forwarded-for': `198.51.100.${i + 1}` } : {},
          body: { email: 'ops@prila.local', password: 'wrong-pass' },
        })).status,
      );
    }
    return codes;
  };

  it('per-IP limit on admin login blocks attempt #11+ from one IP (any non-401 means blocked)', async () => {
    const codes = await attempts(14, '203.0.113.7', false);
    console.log('admin-login codes, same IP        :', codes.join(','));
    expect(codes.slice(10).every((c) => c !== 401)).toBe(true);
  });

  it('FINDING-PROBE: rate-limit rejections are HTTP 429 (not 500)', async () => {
    const codes = await attempts(14, '203.0.113.9', false);
    expect(codes.filter((c) => c !== 401)).toEqual(codes.filter((c) => c !== 401).map(() => 429));
    expect(codes).toContain(429);
  });

  it('FINDING-PROBE: rotating X-Forwarded-For must not bypass the admin-login rate limit', async () => {
    const codes = await attempts(14, '203.0.113.8', true);
    console.log('admin-login codes, spoofed XFF    :', codes.join(','));
    expect(codes.slice(10).some((c) => c !== 401)).toBe(true); // some attempt after #10 must be blocked
  });

  it('admin login: wrong password and unknown email give the same generic 401', async () => {
    await AdminLoginAttempt.deleteMany({}); // the brute-force probes above locked ops@prila.local (429 ADMIN_LOCKED)
    const a = await api('POST', '/admin/login', { body: { email: 'ops@prila.local', password: 'nope-nope' } });
    const b = await api('POST', '/admin/login', { body: { email: 'ghost@prila.local', password: 'nope-nope' } });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.body.error?.message).toBe(b.body.error?.message);
  });
});

describe('0. sandbox sanity (the probes must never leave this machine)', () => {
  it('FCM is disabled and outbound fetch is blocked', async () => {
    const { getMessaging } = await import('../../src/modules/push/service.js');
    await new Promise((r) => setTimeout(r, 300)); // initFcm resolves asynchronously
    expect(getMessaging()).toBeNull();
    await expect(fetch('https://example.invalid/')).rejects.toThrow(/blocked/);
  });
});
