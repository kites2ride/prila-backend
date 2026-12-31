import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { env } from '../src/config/env.js';
import { app, setupTestApp } from './helpers.js';
import { api, login, nextIp, now } from './security/util.js';
import { OtpChallenge, Pilot, RefreshToken, Rider } from '../src/modules/auth/model.js';
import { getCustomerOfferConfig } from '../src/modules/app/service.js';
import { ConfigSingleton } from '../src/modules/app/model.js';
import { flagMockLocation } from '../src/modules/dispatch/intake.js';
import { attachSocket } from '../src/modules/socket/index.js';
import { configCache } from '../src/lib/cache.js';

setupTestApp();
afterAll(async () => {
  await app.io?.close(); // before helpers' afterAll, so app.close() can finish
});
afterEach(() => vi.restoreAllMocks());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const refresh = (refreshToken: string) => api('POST', '/auth/refresh', { body: { refreshToken } });
const jtiOf = (t: string) => (app.jwt.decode(t) as { jti: string }).jti;
/** Moves a rotation into the past, as if the app came back `ms` later. */
const rotatedAgo = (token: string, ms: number) => RefreshToken.updateOne({ jti: jtiOf(token) }, { $set: { revokedAt: new Date(Date.now() - ms) } });

describe('refresh: an answer lost on a weak network does not sign the person out', () => {
  it('minutes later the old token still gets a session, and the token nobody received is dead', async () => {
    const t = await login('customer', '9500000001');
    const lost = (await refresh(t.refresh)).body.data.refreshToken as string; // never reached the phone
    await rotatedAgo(t.refresh, 10 * 60_000);
    const back = await refresh(t.refresh);
    expect(back.status).toBe(200);
    expect(jtiOf(back.body.data.refreshToken)).not.toBe(jtiOf(lost));
    expect((await refresh(back.body.data.refreshToken)).status).toBe(200); // a normal session again
  });

  it('a second lost answer in a row is recovered too', async () => {
    const t = await login('customer', '9500000002');
    await refresh(t.refresh);
    await rotatedAgo(t.refresh, 60 * 60_000);
    await refresh(t.refresh);
    await RefreshToken.updateMany({ userId: t.id as never, revokedBy: 'superseded' }, { $set: { revokedAt: new Date(Date.now() - 60_000) } });
    expect((await refresh(t.refresh)).status).toBe(200);
    expect(await RefreshToken.countDocuments({ userId: t.id as never, revokedAt: { $exists: false } })).toBe(1);
  });

  it('theft is still caught: whoever uses a token that was replaced ends every session', async () => {
    const t = await login('customer', '9500000003');
    const stolen = (await refresh(t.refresh)).body.data.refreshToken as string;
    await rotatedAgo(t.refresh, 60_000);
    const mine = (await refresh(t.refresh)).body.data.refreshToken as string;
    expect((await refresh(stolen)).status).toBe(401);
    expect((await refresh(mine)).status).toBe(401);
  });

  it('after 24 hours, or after logout, the old token is worth nothing', async () => {
    const old = await login('customer', '9500000004');
    await refresh(old.refresh);
    await rotatedAgo(old.refresh, 25 * 60 * 60_000);
    expect((await refresh(old.refresh)).status).toBe(401);

    const out = await login('customer', '9500000005');
    await refresh(out.refresh); // answer lost, then the person logs out with the token they still hold
    expect((await api('POST', '/auth/logout', { body: { refreshToken: out.refresh } })).status).toBe(200);
    expect((await refresh(out.refresh)).status).toBe(401);
    expect(await RefreshToken.countDocuments({ userId: out.id as never, revokedAt: { $exists: false } })).toBe(0);
  });
});

describe('OTP: many first requests at the same moment', () => {
  it('send one code, not one each', async () => {
    const before = env().OTP_RESEND_COOLDOWN_SEC;
    Object.assign(env(), { OTP_RESEND_COOLDOWN_SEC: 30 });
    try {
      const res = await Promise.all(Array.from({ length: 8 }, () => api('POST', '/auth/otp/request', { body: { phone: '9500000010', app: 'customer' } })));
      expect(res.filter((r) => r.status === 200)).toHaveLength(1);
      expect(res.filter((r) => r.status === 429 && r.body.error.code === 'OTP_COOLDOWN')).toHaveLength(7);
      expect(await OtpChallenge.countDocuments({ phone: '+919500000010' })).toBe(1);
      const code = res.find((r) => r.status === 200)!.body.data.debugCode;
      expect((await api('POST', '/auth/otp/verify', { body: { phone: '9500000010', app: 'customer', code } })).status).toBe(200);
    } finally {
      Object.assign(env(), { OTP_RESEND_COOLDOWN_SEC: before });
    }
  });
});

describe('live connections follow the session', () => {
  async function port() {
    if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
    if (!app.io) attachSocket(app);
    return (app.server.address() as AddressInfo).port;
  }
  /** Minimal Socket.IO v4 client over raw WebSocket (socket.io-client is not a dependency). */
  async function connect(ns: '/rider' | '/pilot', token: string) {
    const ws = new WebSocket(`ws://127.0.0.1:${await port()}/socket.io/?EIO=4&transport=websocket`);
    const state = { ws, connected: false, kicked: false };
    await new Promise<void>((resolve) => {
      ws.on('message', (d) => {
        const m = d.toString();
        if (m === '2') ws.send('3');
        else if (m.startsWith('0')) ws.send(`40${ns},${JSON.stringify({ token })}`);
        else if (m.startsWith(`40${ns}`)) {
          state.connected = true;
          resolve();
        } else if (m.startsWith(`44${ns}`)) resolve();
        else if (m.startsWith(`41${ns}`)) state.kicked = true;
      });
      ws.on('close', () => (state.kicked = true));
      ws.on('error', () => resolve());
      setTimeout(resolve, 3000);
    });
    return state;
  }
  const until = async (fn: () => boolean, ms = 4000) => {
    const end = Date.now() + ms;
    while (!fn() && Date.now() < end) await sleep(25);
    return fn();
  };

  it('logout and account deletion close them at once, and only for that person', async () => {
    const a = await login('customer', '9500000020');
    const other = await login('customer', '9500000021');
    const [sa, so] = await Promise.all([connect('/rider', a.access), connect('/rider', other.access)]);
    expect([sa.connected, so.connected]).toEqual([true, true]);
    await api('POST', '/auth/logout', { body: { refreshToken: a.refresh } });
    expect(await until(() => sa.kicked)).toBe(true);
    expect(so.kicked).toBe(false);
    expect((await api('DELETE', '/rider/account', { token: other.access })).status).toBe(200);
    expect(await until(() => so.kicked)).toBe(true);
  });

  it('end when the access token they were opened with runs out', async () => {
    const a = await login('customer', '9500000022');
    const short = app.jwt.sign({ sub: a.id, typ: 'access', exp: now() + 2 } as never);
    const s = await connect('/rider', short);
    expect(s.connected).toBe(true);
    expect(await until(() => s.kicked, 6000)).toBe(true);
  });

  it('a flood of messages from one account is dropped before it reaches the database', async () => {
    const p = await login('pilot', '9500000023');
    const s = await connect('/pilot', p.access);
    expect(s.connected).toBe(true);
    const warn = vi.spyOn(app.log, 'warn');
    const find = vi.spyOn(Pilot, 'findById');
    for (let i = 0; i < 500; i++) s.ws.send(`42/pilot,${JSON.stringify(['pilot:location', { lat: 17.96, lng: 79.59, mocked: true }])}`);
    await until(() => warn.mock.calls.some(([, m]) => String(m).includes('over the limit')));
    await sleep(300);
    expect(warn.mock.calls.filter(([, m]) => String(m).includes('over the limit')).length).toBeGreaterThanOrEqual(1);
    expect(find.mock.calls.length).toBeLessThan(100);
    s.ws.close();
  });
});

describe('personal data and evidence', () => {
  it('a deleted rider leaves no birth date and no gender behind', async () => {
    const r = await login('customer', '9500000030');
    await Rider.updateOne({ _id: r.id }, { $set: { gender: 'female', dob: new Date('1999-05-05'), dobLocked: true } });
    expect((await api('DELETE', '/rider/account', { token: r.access })).status).toBe(200);
    const doc = (await Rider.findById(r.id).lean())!;
    expect(doc.dob).toBeUndefined();
    expect(doc).toMatchObject({ status: 'deleted', gender: 'unspecified', dobLocked: false });
  });

  it('only pilots who may drive can fill the fake-location review list', async () => {
    const p = await login('pilot', '9500000032'); // signed up, no documents
    await flagMockLocation(p.id);
    expect((await Pilot.findById(p.id).lean())!.mockLocationCount ?? 0).toBe(0);
    await Pilot.updateOne({ _id: p.id }, { $set: { kycStatus: 'approved', status: 'active' } });
    await flagMockLocation(p.id);
    expect((await Pilot.findById(p.id).lean())!.mockLocationCount).toBe(1);
  });
});

describe('app start-up and defaults', () => {
  it('bootstrap answers even when the phone sends an impossible position', async () => {
    for (const q of ['lat=999&lng=79.5', 'lat=17.9&lng=-500', 'lat=abc&lng=79']) {
      const res = await api('GET', `/app/bootstrap?app=customer&platform=android&build=1&${q}`, { ip: nextIp() });
      expect(res.status, q).toBe(200);
    }
  });

  it('a config that never chose a PIN mode gets a new PIN per ride; an explicit choice is kept', async () => {
    const set = async (v: boolean | undefined) => {
      await ConfigSingleton.updateOne(
        { key: 'app_config_customer' },
        v === undefined ? { $unset: { 'value.differentRideOtpPerRide': 1 } } : { $set: { 'value.differentRideOtpPerRide': v } },
      );
      configCache.clear();
      return (await getCustomerOfferConfig()).differentRideOtpPerRide;
    };
    expect(await set(undefined)).toBe(true);
    expect(await set(false)).toBe(false);
    expect(await set(true)).toBe(true);
  });

  it('analytics: at most 60 events a minute per account, whatever the IP address', async () => {
    const r = await login('customer', '9500000040');
    const send = () => api('POST', '/analytics/events', { token: r.access, body: { name: 'app_open' } });
    const codes: number[] = [];
    for (let i = 0; i < 65; i++) codes.push((await send()).status);
    expect(codes.slice(0, 60).every((c) => c < 300)).toBe(true);
    expect(codes.slice(60).every((c) => c === 429)).toBe(true);
  });

  it('analytics: a daily budget per account on top', async () => {
    const { MAX_EVENTS_PER_DAY, trackEvent } = await import('../src/modules/analytics/service.js');
    const { AnalyticsEvent } = await import('../src/modules/analytics/model.js');
    vi.spyOn(AnalyticsEvent, 'create').mockResolvedValue([] as never);
    const send = (userId: string) => trackEvent({ name: 'app_open', app: 'customer', userId } as never);
    for (let i = 0; i < MAX_EVENTS_PER_DAY; i++) await send('64b0000000000000000000aa');
    await expect(send('64b0000000000000000000aa')).rejects.toMatchObject({ code: 'RATE_LIMITED', statusCode: 429 });
    await expect(send('64b0000000000000000000ab')).resolves.toBeDefined();
  });
});
