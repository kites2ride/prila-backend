import { beforeEach, describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { configCache } from '../src/lib/cache.js';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { City, ConfigSingleton, FareRule } from '../src/modules/app/model.js';
import { Ride } from '../src/modules/rides/model.js';
import { Coupon } from '../src/modules/coupons/model.js';
import { IncentiveRule, LedgerEntry } from '../src/modules/ledger/model.js';
import { checkIncentives } from '../src/modules/ledger/service.js';
import { evaluateCoupon } from '../src/modules/coupons/service.js';
import { FraudFlag } from '../src/modules/fraud/model.js';
import { DeviceToken } from '../src/modules/push/model.js';
import { normalizePhone } from '../src/modules/fraud/service.js';

setupTestApp();

const auth = (t: string) => ({ authorization: `Bearer ${t}` });
const PICKUP = { lat: 17.9689, lng: 79.5941, name: 'Habsiguda' };
const DROP = { lat: 17.99, lng: 79.61, name: 'Hanamkonda' };

beforeEach(async () => {
  await Promise.all([FraudFlag.deleteMany({}), DeviceToken.deleteMany({}), IncentiveRule.deleteMany({})]);
});

async function mkRider(phone: string) {
  const doc = await Rider.create({ ...DONE_PROFILE, phone });
  return { id: String(doc._id), token: app.jwt.sign({ sub: String(doc._id), typ: 'access' }) };
}
async function mkPilot(phone: string) {
  const doc = await Pilot.create({ phone });
  return { id: String(doc._id), token: app.jwt.sign({ sub: String(doc._id), typ: 'pilot' }) };
}

/** Completed rides inserted natively (no validation) with only the fields incentives read. */
let tick = 0;
async function insertDone(pilotId: string, riderId: string, over: Record<string, unknown> = {}) {
  const now = new Date(Date.now() - 1000 + tick++); // distinct, ordered, still today
  const _id = new Types.ObjectId();
  await Ride.collection.insertOne({
    _id,
    pilotId: new Types.ObjectId(pilotId),
    riderId: new Types.ObjectId(riderId),
    status: 'completed',
    distanceM: 3000,
    fareTotalPaise: 5000,
    createdAt: now,
    completedAt: now,
    updatedAt: now,
    ...over,
  });
  return _id;
}

describe('normalizePhone', () => {
  it('compares +91 / spaced / bare numbers equal', () => {
    expect(normalizePhone('+91 90000 00031')).toBe('9000000031');
    expect(normalizePhone('09000000031')).toBe('9000000031');
    expect(normalizePhone(undefined)).toBe('');
  });
});

describe('self-ride guard in accept()', () => {
  async function bookAs(riderPhone: string, pilotPhone: string) {
    const city = (await City.findOne())!;
    await FareRule.findOneAndUpdate(
      { cityId: city._id, serviceType: 'bike' },
      { cityId: city._id, serviceType: 'bike', version: 1, baseFarePaise: 2000, perKmPaise: 800, perMinutePaise: 100,
        minimumFarePaise: 3000, nightMultiplier: 1, surgeMultiplier: 1, waitingPerMinutePaise: 0,
        cancellationFeePaise: 2000, platformFeePaise: 500 },
      { upsert: true },
    );
    const rider = await mkRider(riderPhone);
    const pilot = await mkPilot(pilotPhone);
    await Pilot.updateOne({ _id: pilot.id }, { $set: { online: true, idle: true, kycStatus: 'approved', vehicleType: 'bike',
      vehicleNumber: 'TS09AB1234', location: { type: 'Point', coordinates: [79.5941, 17.9689] } } });
    await app.inject({ method: 'POST', url: '/api/v1/pilot/online', headers: auth(pilot.token), payload: { online: true, lat: 17.9689, lng: 79.5941 } });
    const est = await app.inject({ method: 'POST', url: '/api/v1/rides/estimate', headers: auth(rider.token),
      payload: { serviceType: 'bike', cityId: String(city._id), pickup: PICKUP, drop: DROP } });
    const b = await app.inject({ method: 'POST', url: '/api/v1/rides', headers: auth(rider.token),
      payload: { quoteId: est.json().data.quoteId, idempotencyKey: `self-${riderPhone}-0001`, paymentMethod: 'cash' } });
    const rideId = b.json().data.id as string;
    const accept = () => app.inject({ method: 'POST', url: `/api/v1/pilot/rides/${rideId}/accept`, headers: auth(pilot.token), payload: { idempotencyKey: `acc-${rideId}` } });
    return { rider, pilot, rideId, accept };
  }

  it('rejects when rider and pilot share a phone, and records a SELF_RIDE_BLOCKED flag', async () => {
    const s = await bookAs('9000000031', '+91 9000000031');
    const res = await s.accept();
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('SELF_RIDE_NOT_ALLOWED');
    expect((await Ride.findById(s.rideId))!.status).toBe('searching');
    const flag = await FraudFlag.findOne({ type: 'SELF_RIDE_BLOCKED' }).lean();
    expect(String(flag!.rideId)).toBe(s.rideId);
    expect(String(flag!.pilotId)).toBe(s.pilot.id);
    expect(flag!.status).toBe('open');
  });

  it('lets a different pilot accept, and the same phone through when blockSelfRides is off', async () => {
    const ok = await bookAs('9000000032', '9000000033');
    expect((await ok.accept()).statusCode).toBe(200);

    const doc = await ConfigSingleton.findOne({ key: 'dispatch' });
    await ConfigSingleton.updateOne({ key: 'dispatch' }, { $set: { value: { ...(doc!.value as object), blockSelfRides: false } } });
    configCache.clear();
    const off = await bookAs('9000000034', '9000000034');
    expect((await off.accept()).statusCode).toBe(200);
    expect(await FraudFlag.countDocuments({ type: 'SELF_RIDE_BLOCKED' })).toBe(0);
  });
});

describe('incentive eligibility', () => {
  async function rule(over: Record<string, unknown> = {}) {
    const city = (await City.findOne())!;
    await IncentiveRule.create({
      code: 'TRIPS2', title: 'Two trips', enabled: true, amountPaise: 5000, trigger: 'trips_per_day',
      threshold: 2, cityId: city._id, ...over,
    });
    return String(city._id);
  }
  const credits = (pilotId: string) => LedgerEntry.countDocuments({ type: 'incentive', pilotId: new Types.ObjectId(pilotId) });

  it('ignores sub-minimum distance and fare trips', async () => {
    const cityId = await rule();
    const pilot = await mkPilot('9000000041');
    const [a, b, c, d] = await Promise.all([mkRider('9000000042'), mkRider('9000000043'), mkRider('9000000044'), mkRider('9000000045')]);
    await insertDone(pilot.id, a.id, { distanceM: 100 }); // stationary loop
    await insertDone(pilot.id, b.id, { fareTotalPaise: 500 }); // ₹5 dummy ride
    await insertDone(pilot.id, c.id); // counts
    await checkIncentives(pilot.id, cityId);
    await new Promise((r) => setTimeout(r, 50));
    expect(await credits(pilot.id)).toBe(0);

    await insertDone(pilot.id, d.id); // second real trip
    await checkIncentives(pilot.id, cityId);
    expect(await credits(pilot.id)).toBe(1);
  });

  it('measured distance beats the quoted one', async () => {
    const cityId = await rule({ threshold: 1 });
    const pilot = await mkPilot('9000000046');
    const a = await mkRider('9000000047');
    await insertDone(pilot.id, a.id, { distanceM: 4000, actualDistanceMeters: 50 });
    await checkIncentives(pilot.id, cityId);
    expect(await credits(pilot.id)).toBe(0);
  });

  it('caps trips per rider-pilot pair per day and flags the extra one without touching the ride', async () => {
    const cityId = await rule({ threshold: 3 });
    const pilot = await mkPilot('9000000051');
    const a = await mkRider('9000000052');
    const b = await mkRider('9000000053');
    await insertDone(pilot.id, a.id);
    await insertDone(pilot.id, a.id);
    const third = await insertDone(pilot.id, a.id); // over the pair cap of 2
    await checkIncentives(pilot.id, cityId);
    expect(await credits(pilot.id)).toBe(0); // only 2 count, threshold 3

    const flag = await FraudFlag.findOne({ type: 'REPEAT_PAIR_CAP' }).lean();
    expect(String(flag!.rideId)).toBe(String(third));
    expect(String(flag!.riderId)).toBe(a.id);
    expect((await Ride.collection.findOne({ _id: third }))!.status).toBe('completed'); // trip untouched

    await insertDone(pilot.id, b.id); // a different rider: now 3 count
    await checkIncentives(pilot.id, cityId);
    expect(await credits(pilot.id)).toBe(1);
    expect(await FraudFlag.countDocuments({ type: 'REPEAT_PAIR_CAP' })).toBe(1); // re-check does not duplicate it
  });

  it('honours per-rule overrides', async () => {
    const cityId = await rule({ threshold: 1, minFarePaise: 100, minDistanceMeters: 50, maxTripsPerPairPerDay: 5 });
    const pilot = await mkPilot('9000000054');
    const a = await mkRider('9000000055');
    await insertDone(pilot.id, a.id, { distanceM: 80, fareTotalPaise: 200 });
    await checkIncentives(pilot.id, cityId);
    expect(await credits(pilot.id)).toBe(1);
  });
});

describe('device id: shared-device flag and new-user coupon soft-fail', () => {
  const register = (token: string, deviceId?: string, pushToken = `tok-${Math.random().toString(36).slice(2)}-xxxxxxxx`) =>
    app.inject({ method: 'POST', url: '/api/v1/devices/push-token', headers: auth(token), payload: { pushToken, platform: 'android', ...(deviceId ? { deviceId } : {}) } });

  it('older builds without deviceId still register (backward compatible)', async () => {
    const r = await mkRider('9000000061');
    expect((await register(r.token)).statusCode).toBe(200);
    expect(await FraudFlag.countDocuments()).toBe(0);
  });

  it('flags a device shared by a rider and a pilot, and by two riders (once per pair)', async () => {
    const rider = await mkRider('9000000062');
    const pilot = await mkPilot('9000000063');
    const rider2 = await mkRider('9000000064');
    await register(rider.token, 'device-abcdef-01');
    expect(await FraudFlag.countDocuments()).toBe(0);
    await register(pilot.token, 'device-abcdef-01');
    await register(pilot.token, 'device-abcdef-01'); // again: no duplicate
    await register(rider2.token, 'device-abcdef-01');
    const flags = await FraudFlag.find({ type: 'SHARED_DEVICE' }).lean();
    expect(flags.length).toBe(3); // rider<>pilot, rider2<>rider, rider2<>pilot
    expect(flags.every((f) => f.deviceId === 'device-abcdef-01' && f.status === 'open')).toBe(true);
  });

  it('soft-fails a new_users coupon when another account on the device already completed a ride', async () => {
    await Coupon.create({ code: 'NEW50', title: 'New', discountType: 'flat', discountValue: 1000, audience: 'new_users' });
    const doc = await ConfigSingleton.findOne({ key: 'app_config_customer' });
    await ConfigSingleton.updateOne({ key: 'app_config_customer' }, { $set: { value: { ...(doc!.value as object), couponsEnabled: true } } });
    const { configCache } = await import('../src/lib/cache.js');
    configCache.clear();

    const old = await mkRider('9000000071');
    const fresh = await mkRider('9000000072');
    const pilot = await mkPilot('9000000073');
    await insertDone(pilot.id, old.id); // `old` has a completed ride
    await register(old.token, 'device-shared-xyz');
    const input = { code: 'NEW50', riderId: fresh.id, serviceType: 'bike', farePaise: 5000, paymentMethod: 'cash' };

    expect((await evaluateCoupon(input)).discountPaise).toBe(1000); // no device link yet

    await register(fresh.token, 'device-shared-xyz');
    await expect(evaluateCoupon(input)).rejects.toMatchObject({ code: 'COUPON_AUDIENCE', message: expect.stringContaining('new device') });

    await DeviceToken.updateMany({ userId: new Types.ObjectId(fresh.id) }, { $set: { deviceId: 'device-own-123456' } });
    expect((await evaluateCoupon(input)).discountPaise).toBe(1000); // own device again: allowed
  });
});

describe('GET/PATCH /admin/fraud/flags', () => {
  async function adminToken() {
    const r = await app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' } });
    return r.json().data.accessToken as string;
  }

  it('requires admin, filters by status / type, paginates, and reviews a flag', async () => {
    const anon = await app.inject({ method: 'GET', url: '/api/v1/admin/fraud/flags' });
    expect(anon.statusCode).toBe(401);

    await FraudFlag.create([
      { type: 'SELF_RIDE_BLOCKED' },
      { type: 'REPEAT_PAIR_CAP' },
      { type: 'SHARED_DEVICE', deviceId: 'device-abcdef-09' },
    ]);
    const t = await adminToken();
    const all = await app.inject({ method: 'GET', url: '/api/v1/admin/fraud/flags?limit=2', headers: auth(t) });
    expect(all.json().data).toMatchObject({ total: 3, limit: 2 });
    expect(all.json().data.items.length).toBe(2);

    const byType = await app.inject({ method: 'GET', url: '/api/v1/admin/fraud/flags?type=SHARED_DEVICE', headers: auth(t) });
    expect(byType.json().data.items.map((f: { type: string }) => f.type)).toEqual(['SHARED_DEVICE']);

    const id = byType.json().data.items[0]._id as string;
    const bad = await app.inject({ method: 'PATCH', url: `/api/v1/admin/fraud/flags/${id}`, headers: auth(t), payload: { status: 'open' } });
    expect(bad.statusCode).toBe(400);
    const done = await app.inject({ method: 'PATCH', url: `/api/v1/admin/fraud/flags/${id}`, headers: auth(t), payload: { status: 'dismissed', note: 'family phone' } });
    expect(done.statusCode).toBe(200);
    expect(done.json().data).toMatchObject({ status: 'dismissed', note: 'family phone', reviewedBy: 'ops@prila.local' });

    const open = await app.inject({ method: 'GET', url: '/api/v1/admin/fraud/flags?status=open', headers: auth(t) });
    expect(open.json().data.total).toBe(2);
    const missing = await app.inject({ method: 'PATCH', url: `/api/v1/admin/fraud/flags/${new Types.ObjectId()}`, headers: auth(t), payload: { status: 'actioned' } });
    expect(missing.statusCode).toBe(404);
  });
});
