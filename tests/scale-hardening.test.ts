import { afterEach, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';
import { rateLimitKey, USER_MAX_PER_MIN } from '../src/lib/rateLimit.js';
import { AnalyticsEvent } from '../src/modules/analytics/model.js';
import { migrateAnalyticsIndexes } from '../src/modules/analytics/indexes.js';
import { ConfigSingleton } from '../src/modules/app/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { getDispatchConfig } from '../src/modules/dispatch/config.js';
import { locationStore } from '../src/modules/dispatch/locationStore.js';
import { markDirty, persistPositions } from '../src/modules/dispatch/persistence.js';
import { resolveAudience } from '../src/modules/push/notificationService.js';
import { Ride, RIDE_STATUSES } from '../src/modules/rides/model.js';
import { serializeRide } from '../src/modules/rides/service.js';
import { app, DONE_PROFILE, setupTestApp } from './helpers.js';

setupTestApp();
afterEach(() => vi.restoreAllMocks());

let seq = 0;
const nextIp = () => `203.0.113.${(seq += 1)}`;
const token = (sub: string, typ: 'access' | 'pilot' | 'admin') => app.jwt.sign({ sub, typ });

async function rider() {
  const r = await Rider.create({ ...DONE_PROFILE, phone: `97${20_000_000 + seq++}` });
  return { id: String(r._id), token: token(String(r._id), 'access') };
}
async function pilot(extra: object = {}) {
  const p = await Pilot.create({ phone: `96${20_000_000 + seq++}`, status: 'active', name: 'Ravi', vehicleType: 'bike', vehicleNumber: 'TS09AB1234', kycStatus: 'approved', ...extra });
  return { id: String(p._id), token: token(String(p._id), 'pilot') };
}
const place = (n: number) => ({ name: `P${n}`, address: 'Hanamkonda, Warangal', location: { type: 'Point', coordinates: [79.5 + n / 100, 17.9] } });
const rideDoc = (riderId: string, pilotId: string | null, status: string) => ({
  riderId: new Types.ObjectId(riderId), pilotId: pilotId ? new Types.ObjectId(pilotId) : null, status, serviceType: 'bike', quoteId: 'q',
  pickup: place(1), drop: place(2), distanceM: 5000, durationSec: 600, startOtpHint: '1234',
});
const get = (url: string, tok?: string, ip = nextIp()) =>
  app.inject({ method: 'GET', url: `/api/v1${url}`, remoteAddress: ip, headers: tok ? { authorization: `Bearer ${tok}` } : {} });

describe('rate limits behind a shared carrier IP', () => {
  it('counts signed-in users per account: one noisy user never blocks the others on the same IP', async () => {
    const ip = nextIp();
    const [noisy, quiet] = [await rider(), await rider()];
    for (let i = 0; i < USER_MAX_PER_MIN; i += 1) expect((await get('/rides/active', noisy.token, ip)).statusCode).toBe(200);
    const blocked = await get('/rides/active', noisy.token, ip);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('RATE_LIMITED');
    expect((await get('/rides/active', quiet.token, ip)).statusCode).toBe(200);
    expect((await get('/health', undefined, ip)).statusCode).toBe(200);
  });

  it('forged and expired tokens are counted per IP', () => {
    const key = rateLimitKey(app);
    const req = (authorization?: string, url = '/api/v1/rides/:id') => ({ headers: { authorization }, routeOptions: { url }, ip: '203.0.113.200' }) as never;
    const good = token('abc', 'access');
    expect(key(req(`Bearer ${good}`))).toBe('user:access:abc');
    expect(key(req(`Bearer ${good.slice(0, -3)}xyz`))).toBe('ip:203.0.113.200');
    expect(key(req(`Bearer ${app.jwt.sign({ sub: 'abc', typ: 'access' }, { expiresIn: -10 } as never)}`))).toBe('ip:203.0.113.200');
    expect(key(req())).toBe('ip:203.0.113.200');
    // Login / OTP guessing budgets cannot be multiplied with rider accounts.
    expect(key(req(`Bearer ${good}`, '/api/v1/admin/login'))).toBe('ip:203.0.113.200');
    expect(key(req(`Bearer ${good}`, '/api/v1/auth/otp/verify'))).toBe('ip:203.0.113.200');
  });

  it('TRUST_PROXY_IPS default: real client behind a Docker / host proxy, no spoofing on a direct connection', async () => {
    const login = (remoteAddress: string, xff: string) =>
      app.inject({ method: 'POST', url: '/api/v1/admin/login', remoteAddress, headers: { 'x-forwarded-for': xff }, payload: { email: `no${(seq += 1)}@prila.local`, password: 'wrong-password' } });
    const [a, b, direct] = [nextIp(), nextIp(), nextIp()];
    for (const proxy of ['172.18.0.1', '127.0.0.1']) for (let i = 0; i < 5; i += 1) expect((await login(proxy, a)).statusCode).toBe(401);
    expect((await login('172.18.0.1', a)).statusCode).toBe(429); // both proxies resolved to the same client
    expect((await login('172.18.0.1', b)).statusCode).toBe(401); // another client behind the same proxy
    for (let i = 0; i < 10; i += 1) expect((await login(direct, `198.51.100.${i}`)).statusCode).toBe(401);
    expect((await login(direct, '198.51.100.99')).statusCode).toBe(429); // header ignored from a public peer
  });
});

describe('ride polls', () => {
  it('a lean ride serializes exactly like a hydrated one, also for old rows without newer fields', async () => {
    const [r, p] = [await rider(), await pilot()];
    for (const status of RIDE_STATUSES) {
      const raw = { ...rideDoc(r.id, p.id, status), fare: { totalPaise: 7000, configVersion: 3 }, createdAt: new Date(), updatedAt: new Date() };
      const { insertedId } = await Ride.collection.insertOne(raw as never);
      const [doc, lean] = [(await Ride.findById(insertedId))!, (await Ride.findById(insertedId).lean())!];
      for (const viewer of ['rider', 'pilot', 'admin'] as const) {
        const json = (v: unknown) => JSON.parse(JSON.stringify(v));
        expect(json(serializeRide(lean, { viewer }))).toEqual(json(serializeRide(doc, { viewer })));
      }
      await Ride.deleteOne({ _id: insertedId });
    }
  });

  it('reads the ride once and the pilot once before pickup, and keeps OTP, phone and card', async () => {
    const [r, p] = [await rider(), await pilot({ ratingAvg: 4.5, ratingCount: 9 })];
    const ride = await Ride.create({ ...rideDoc(r.id, p.id, 'pilot_arriving'), dispatchLog: [{ at: 'x', event: 'batch_offer' }] } as never);
    await get(`/rides/${ride._id}`, r.token); // warms the 15 s account-status cache
    const reads: string[] = [];
    mongoose.set('debug', (coll: string, method: string) => reads.push(`${coll}.${method}`));
    const res = await get(`/rides/${ride._id}`, r.token);
    mongoose.set('debug', false);
    expect(reads.sort()).toEqual(['pilots.findOne', 'rides.findOne']);
    expect(res.json().data).toMatchObject({
      status: 'pilot_arriving', startOtp: '1234', pilotPhone: expect.stringMatching(/^\d{10}$/),
      pilot: { name: 'Ravi', vehicleType: 'bike', vehicleNumber: 'TS09AB1234', rating: 4.5, ratingCount: 9, photoUrl: null },
    });
    expect(res.json().data.pilot).not.toHaveProperty('phone');
    expect(res.json().data).not.toHaveProperty('dispatchLog');
  });

  it("another rider's ride is 403, and phone / OTP disappear once the trip starts", async () => {
    const [r, other, p] = [await rider(), await rider(), await pilot()];
    const ride = await Ride.create(rideDoc(r.id, p.id, 'in_progress') as never);
    expect((await get(`/rides/${ride._id}`, other.token)).statusCode).toBe(403);
    const data = (await get(`/rides/${ride._id}`, r.token)).json().data;
    expect(data.pilotPhone).toBeNull();
    expect(data).not.toHaveProperty('startOtp');
    expect(data.pilot.name).toBe('Ravi');
  });

  it('the pilot poll does not count rides', async () => {
    const [r, p] = [await rider(), await pilot({ online: true })];
    const ride = await Ride.create(rideDoc(r.id, p.id, 'in_progress') as never);
    await get('/pilot/rides/active', p.token);
    const reads: string[] = [];
    mongoose.set('debug', (coll: string, method: string) => reads.push(`${coll}.${method}`));
    const res = await get('/pilot/rides/active', p.token);
    mongoose.set('debug', false);
    expect(reads.sort()).toEqual(['pilots.findOne', 'rides.findOne']);
    expect(res.json().data).toMatchObject({ online: true, ride: { id: String(ride._id) } });
  });
});

describe('dispatch config cache', () => {
  it('is served from memory, and an admin save applies at once', async () => {
    const before = await getDispatchConfig();
    const read = vi.spyOn(ConfigSingleton, 'findOne');
    for (let i = 0; i < 20; i += 1) await getDispatchConfig();
    expect(read).not.toHaveBeenCalled();
    const stored = (await ConfigSingleton.findOne({ key: 'dispatch' }).lean())!;
    const res = await app.inject({
      method: 'PATCH', url: '/api/v1/admin/config/dispatch', headers: { authorization: `Bearer ${token('ops@prila.local', 'admin')}` },
      payload: { value: { ...(stored.value as object), batchSize: before.batchSize + 1 } },
    });
    expect(res.statusCode).toBe(200);
    expect((await getDispatchConfig()).batchSize).toBe(before.batchSize + 1);
  });
});

describe('pilot position saves', () => {
  const live = (pilotId: string, lat: number) =>
    locationStore.upsert({ pilotId, lat, lng: 79.6, cell: 'c1', updatedAt: Date.now(), idleSince: Date.now(), status: 'idle', serviceTypes: ['bike'], online: true });
  const savedLat = async (id: string) => (await Pilot.findById(id).lean())?.location?.coordinates?.[1];

  it('a failed batch is kept and saved on the next run, even if the pilot has left the live store', async () => {
    const [a, b] = [await pilot(), await pilot()];
    live(a.id, 17.1);
    live(b.id, 17.2);
    markDirty(a.id);
    markDirty(b.id);
    const write = vi.spyOn(Pilot, 'bulkWrite').mockRejectedValueOnce(new Error('connection lost'));
    await expect(persistPositions()).resolves.toBeUndefined();
    expect(await savedLat(a.id)).toBeUndefined();
    locationStore.remove(a.id); // went offline meanwhile
    live(b.id, 17.3); // moved meanwhile: the newest position wins
    await persistPositions();
    expect([await savedLat(a.id), await savedLat(b.id)]).toEqual([17.1, 17.3]);
    await persistPositions(); // nothing left to save
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('a ping that lands during a write is saved by the next run', async () => {
    const p = await pilot();
    live(p.id, 17.4);
    markDirty(p.id);
    const first = persistPositions();
    live(p.id, 17.5);
    markDirty(p.id);
    await first;
    await persistPositions();
    expect(await savedLat(p.id)).toBe(17.5);
  });
});

describe('health', () => {
  it('is 503 with the same body when MongoDB does not answer', async () => {
    expect((await get('/health')).json().data).toMatchObject({ status: 'ok', db: 'up' });
    vi.spyOn(mongoose.connection.db!, 'command').mockRejectedValue(new Error('down'));
    const res = await get('/health');
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ ok: true, data: { status: 'degraded', db: 'down', uptimeSec: expect.any(Number) } });
  });
});

describe('inactive customers audience', () => {
  it('is every active rider who has ridden before but not in the last 7 days', async () => {
    const [old, recent, never] = [await rider(), await rider(), await rider()];
    const at = (days: number) => new Date(Date.now() - days * 86_400_000);
    await Ride.collection.insertMany([
      { ...rideDoc(old.id, null, 'paid'), createdAt: at(20) },
      { ...rideDoc(recent.id, null, 'paid'), createdAt: at(20) },
      { ...rideDoc(recent.id, null, 'paid'), createdAt: at(2) },
    ] as never);
    const { userIds } = await resolveAudience('inactive_customers_7d');
    expect(userIds).toEqual([old.id]);
    expect(userIds).not.toContain(never.id);
  });
});

describe('analytics index migration', () => {
  it('replaces the old plain index with the 90-day TTL, drops unused ones, keeps the data, and is repeatable', async () => {
    const coll = AnalyticsEvent.collection;
    await AnalyticsEvent.init();
    await coll.dropIndexes();
    await coll.createIndexes([{ key: { at: 1 } }, { key: { userId: 1 } }, { key: { sessionId: 1 } }, { key: { name: 1 } }]);
    await AnalyticsEvent.create({ name: 'login', app: 'customer' });
    expect((await migrateAnalyticsIndexes()).sort()).toEqual(['at_1', 'sessionId_1', 'userId_1']);
    const idx = await coll.indexes();
    expect(idx.map((i) => i.name).sort()).toEqual(['_id_', 'app_1', 'at_-1_name_1', 'at_1', 'name_1']);
    expect(idx.find((i) => i.name === 'at_1')?.expireAfterSeconds).toBe(90 * 86_400);
    expect(await AnalyticsEvent.countDocuments()).toBe(1);
    expect(await migrateAnalyticsIndexes()).toEqual([]);
  });
});
