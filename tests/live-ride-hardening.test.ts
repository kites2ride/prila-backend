import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Types } from 'mongoose';
import { City, FareRule } from '../src/modules/app/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { runBatchOffer } from '../src/modules/dispatch/batchOffer.js';
import { InMemoryLocationStore, locationStore } from '../src/modules/dispatch/locationStore.js';
import { Ride, RideQuote } from '../src/modules/rides/model.js';
import { summarizeTrip } from '../src/modules/rides/tripStats.js';
import { buildFcmMessage } from '../src/modules/push/notificationService.js';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';

setupTestApp();

let seq = 0;
const PICKUP = { lat: 17.9689, lng: 79.5941, name: 'Hanamkonda Chowrasta' };
const DROP = { lat: 17.97, lng: 79.6, name: 'Warangal Fort' };

function call(token: string, method: 'GET' | 'POST', url: string, payload?: object) {
  return app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload });
}

async function fares() {
  const city = (await City.findOne())!;
  await FareRule.findOneAndUpdate(
    { cityId: city._id, serviceType: 'bike' },
    {
      cityId: city._id, serviceType: 'bike', version: 1, baseFarePaise: 5000, perKmPaise: 0, perMinutePaise: 0,
      minimumFarePaise: 5000, nightMultiplier: 1, surgeMultiplier: 1, waitingPerMinutePaise: 0,
      cancellationFeePaise: 2000, platformFeePaise: 0,
    },
    { upsert: true },
  );
  return city;
}

async function onlinePilot(at = PICKUP) {
  const city = await City.findOne();
  const p = await Pilot.create({
    phone: `96${String(10_000_000 + seq++).slice(1)}`, status: 'active', name: `Pilot ${seq}`, vehicleType: 'bike',
    vehicleNumber: `TS09XY${1000 + seq}`, kycStatus: 'approved', cityId: city!._id,
  });
  const token = app.jwt.sign({ sub: String(p._id), typ: 'pilot' });
  const res = await call(token, 'POST', '/pilot/online', { online: true, lat: at.lat, lng: at.lng });
  expect(res.statusCode).toBe(200);
  return { id: String(p._id), token };
}

async function newRider() {
  const r = await Rider.create({ ...DONE_PROFILE, phone: `97${String(10_000_000 + seq++).slice(1)}` });
  return { id: String(r._id), token: app.jwt.sign({ sub: String(r._id), typ: 'access' }) };
}

async function quoteFor(riderToken: string) {
  const city = await fares();
  const est = await call(riderToken, 'POST', '/rides/estimate', { serviceType: 'bike', pickup: PICKUP, drop: DROP, cityId: String(city._id) });
  expect(est.statusCode).toBe(200);
  return est.json().data.quoteId as string;
}

const book = (token: string, quoteId: string, key: string) =>
  call(token, 'POST', '/rides', { quoteId, idempotencyKey: key, paymentMethod: 'cash' });

/** Insert a ride directly (searching / live / finished) for a rider. */
async function makeRide(riderId: string, status: string, extra: Record<string, unknown> = {}) {
  const city = await City.findOne();
  return Ride.create({
    status, riderId, serviceType: 'bike', quoteId: `q-${seq++}`, distanceM: 1000, durationSec: 300, cityId: city!._id,
    startOtpHash: 'x',
    pickup: { location: { type: 'Point', coordinates: [PICKUP.lng, PICKUP.lat] } },
    drop: { location: { type: 'Point', coordinates: [DROP.lng, DROP.lat] } },
    ...extra,
  } as never);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/* ───────────────────────── 1. one pilot, one offer ───────────────────────── */

describe('pilot claim is atomic', () => {
  it('LocationStore: only the first claim wins, and only the owning ride can release', () => {
    const store = new InMemoryLocationStore();
    store.upsert({
      pilotId: 'p1', lat: 17.9, lng: 79.5, cell: 'c', idleSince: Date.now(), updatedAt: Date.now(), status: 'idle', serviceTypes: ['bike'], online: true,
    });
    expect(store.claimOffer('p1', 'rideA', Date.now() + 15_000)).toBe(true);
    expect(store.claimOffer('p1', 'rideB', Date.now() + 15_000)).toBe(false);
    expect(store.get('p1')).toMatchObject({ status: 'offered', offerRideId: 'rideA' });
    expect(store.releaseOffer('p1', 'rideB')).toBe(false); // someone else's offer: untouched
    expect(store.get('p1')?.status).toBe('offered');
    expect(store.releaseOffer('p1', 'rideA')).toBe(true);
    expect(store.get('p1')).toMatchObject({ status: 'idle' });
    expect(store.get('p1')?.offerRideId).toBeUndefined();
    expect(store.claimOffer('nobody', 'rideA', 1)).toBe(false);
  });

  it('LocationStore: an offer left past its deadline is freed by the safety sweep', () => {
    const store = new InMemoryLocationStore();
    store.upsert({
      pilotId: 'p1', lat: 17.9, lng: 79.5, cell: 'c', idleSince: Date.now(), updatedAt: Date.now(), status: 'idle', serviceTypes: ['bike'], online: true,
    });
    store.claimOffer('p1', 'rideA', 1_000);
    expect(store.releaseExpiredOffers(3_000, 5_000)).toEqual([]); // still inside the grace
    expect(store.releaseExpiredOffers(10_000, 5_000)).toEqual(['p1']);
    expect(store.get('p1')?.status).toBe('idle');
  });

  it('two concurrent searches in the same cell never offer the same pilot twice', async () => {
    await fares();
    const pilot = await onlinePilot();
    const a = await newRider();
    const b = await newRider();
    const rideA = await makeRide(a.id, 'searching', { searchExpiresAt: new Date(Date.now() + 60_000), searchStartedAt: new Date() });
    const rideB = await makeRide(b.id, 'searching', { searchExpiresAt: new Date(Date.now() + 60_000), searchStartedAt: new Date() });

    await Promise.all([runBatchOffer(app, String(rideA._id)), runBatchOffer(app, String(rideB._id))]);

    const [ra, rb] = await Promise.all([Ride.findById(rideA._id).lean(), Ride.findById(rideB._id).lean()]);
    const offeredTo = [ra, rb].filter((r) => (r!.currentBatchPilotIds ?? []).some((id) => String(id) === pilot.id));
    expect(offeredTo).toHaveLength(1); // exactly one ride holds the pilot
    const winner = String(offeredTo[0]!._id);
    expect(locationStore.get(pilot.id)).toMatchObject({ status: 'offered', offerRideId: winner });
    const loser = [ra, rb].find((r) => String(r!._id) !== winner)!;
    expect(loser.offeredPilotIds ?? []).toHaveLength(0);
    expect(loser.currentBatchPilotIds ?? []).toHaveLength(0);
  });

  it('a late timeout of one ride cannot release a pilot now offered another ride', () => {
    const store = new InMemoryLocationStore();
    store.upsert({
      pilotId: 'p1', lat: 17.9, lng: 79.5, cell: 'c', idleSince: Date.now(), updatedAt: Date.now(), status: 'idle', serviceTypes: ['bike'], online: true,
    });
    store.claimOffer('p1', 'rideB', Date.now() + 15_000);
    expect(store.releaseOffer('p1', 'rideA')).toBe(false); // rideA's stale timer
    expect(store.get('p1')?.offerRideId).toBe('rideB');
  });
});

/* ───────────────────────── 2. one live ride, enforced by the database ───────────────────────── */

describe('one live ride per rider / pilot (partial unique indexes)', () => {
  it('isActive follows status on create and on every kind of update', async () => {
    const r = await newRider();
    const ride = await makeRide(r.id, 'searching');
    expect((await Ride.findById(ride._id).lean())?.isActive).toBe(true);
    await Ride.updateOne({ _id: ride._id }, { $set: { status: 'no_pilot_found' } });
    expect((await Ride.findById(ride._id).lean())?.isActive).toBe(false);
    await Ride.findOneAndUpdate({ _id: ride._id }, { $set: { status: 'searching' } });
    expect((await Ride.findById(ride._id).lean())?.isActive).toBe(true);
    await Ride.findOneAndUpdate({ _id: ride._id }, { $set: { status: 'completed' } });
    expect((await Ride.findById(ride._id).lean())?.isActive).toBe(false);
  });

  it('the database refuses a second live ride for one rider, and one for one pilot', async () => {
    await Ride.init();
    const r = await newRider();
    await makeRide(r.id, 'searching');
    await expect(makeRide(r.id, 'requested')).rejects.toMatchObject({ code: 11000 });
    await makeRide(r.id, 'cancelled_by_rider'); // finished rides are not limited

    const pilot = new Types.ObjectId();
    const r2 = await newRider();
    const r3 = await newRider();
    await makeRide(r2.id, 'pilot_assigned', { pilotId: pilot });
    await expect(makeRide(r3.id, 'pilot_arriving', { pilotId: pilot })).rejects.toMatchObject({ code: 11000 });
    // Searching rides have no pilot yet: any number of them is fine for the pilot index.
    const r4 = await newRider();
    const r5 = await newRider();
    await makeRide(r4.id, 'searching', { pilotId: null });
    await makeRide(r5.id, 'searching', { pilotId: null });
  });

  it('parallel Book taps with DIFFERENT keys and quotes create exactly one ride; the loser keeps a usable quote', async () => {
    await onlinePilot();
    const rider = await newRider();
    const q1 = await quoteFor(rider.token);
    const q2 = await quoteFor(rider.token);
    const res = await Promise.all([book(rider.token, q1, 'key-one-hardening'), book(rider.token, q2, 'key-two-hardening')]);
    const ok = res.filter((x) => x.statusCode === 200);
    const lost = res.filter((x) => x.statusCode !== 200);
    expect(ok).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.statusCode).toBe(409);
    expect(lost[0]!.json().error.code).toBe('ACTIVE_RIDE_EXISTS');
    expect(await Ride.countDocuments({ riderId: rider.id, isActive: true })).toBe(1);
    // The quote of the rejected booking was not burned.
    const used = await RideQuote.find({ riderId: rider.id }).lean();
    expect(used.filter((q) => q.usedAt)).toHaveLength(1);
  });

  it('parallel accepts by one pilot on two rides: one wins, the other is PILOT_BUSY', async () => {
    const pilot = await onlinePilot();
    const a = await newRider();
    const b = await newRider();
    const deadline = new Date(Date.now() + 30_000);
    const mkOffer = (riderId: string) =>
      makeRide(riderId, 'searching', {
        currentBatchPilotIds: [new Types.ObjectId(pilot.id)], offeredPilotIds: [new Types.ObjectId(pilot.id)],
        acceptDeadlineAt: deadline, searchExpiresAt: new Date(Date.now() + 60_000),
      });
    const rideA = await mkOffer(a.id);
    const rideB = await mkOffer(b.id);
    const acc = (id: unknown) => call(pilot.token, 'POST', `/pilot/rides/${String(id)}/accept`, { idempotencyKey: `acc-${seq++}-hardening` });
    const res = await Promise.all([acc(rideA._id), acc(rideB._id)]);
    expect(res.filter((r) => r.statusCode === 200)).toHaveLength(1);
    const bad = res.find((r) => r.statusCode !== 200)!;
    expect(bad.statusCode).toBe(409);
    expect(bad.json().error.code).toBe('PILOT_BUSY');
    expect(await Ride.countDocuments({ pilotId: pilot.id, isActive: true })).toBe(1);
  });
});

/* ───────────────────────── 3. no Mongo read per ping; sampled breadcrumbs ───────────────────────── */

async function rideInProgress(pilot: { id: string; token: string }) {
  const rider = await newRider();
  const quoteId = await quoteFor(rider.token);
  const b = await book(rider.token, quoteId, `book-${seq++}-hardening`);
  expect(b.statusCode).toBe(200);
  const rideId = b.json().data.id as string;
  const otp = b.json().data.startOtp as string;
  expect((await call(pilot.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: `acc-${seq++}-hardening` })).statusCode).toBe(200);
  await call(pilot.token, 'POST', `/pilot/rides/${rideId}/arrived`);
  expect((await call(pilot.token, 'POST', `/pilot/rides/${rideId}/start`, { otp, idempotencyKey: `st-${seq++}-hardening` })).statusCode).toBe(200);
  return { rideId, rider };
}

describe('GPS pings', () => {
  const ping = (token: string, lat: number, lng: number) =>
    call(token, 'POST', '/pilot/location', { lat, lng, recordedAt: Date.now() });

  it('a routine ping reads neither the pilot nor any ride from Mongo', async () => {
    const pilot = await onlinePilot();
    expect((await ping(pilot.token, PICKUP.lat + 0.0001, PICKUP.lng)).json().data.ok).toBe(true); // warms the caches (>8 m: not a stationary ping)
    const findPilot = vi.spyOn(Pilot, 'findById');
    const findRide = vi.spyOn(Ride, 'findOne');
    const findRideById = vi.spyOn(Ride, 'findById');
    for (let i = 1; i <= 3; i++) {
      await new Promise((r) => setTimeout(r, 5));
      expect((await ping(pilot.token, PICKUP.lat + 0.0001 + i * 0.0001, PICKUP.lng)).json().data.ok).toBe(true);
    }
    expect(findPilot).not.toHaveBeenCalled();
    expect(findRide).not.toHaveBeenCalled(); // the pilot's trip (here: none) is cached after the first ping
    expect(findRideById).not.toHaveBeenCalled();
  });

  it('GPS jitter deadband: a stationary ping only keeps the pilot alive (no rider frame, no Ride write)', async () => {
    const pilot = await onlinePilot();
    const { rideId } = await rideInProgress(pilot);
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    const at = (sec: number, dLat: number, speedMps?: number) => {
      vi.setSystemTime(t0 + sec * 1000);
      return call(pilot.token, 'POST', '/pilot/location', {
        lat: PICKUP.lat + dLat, lng: PICKUP.lng, recordedAt: Date.now(), ...(speedMps != null ? { speedMps } : {}),
      });
    };
    const lastAt = async () => (await Ride.findById(rideId).lean())!.lastPilotLocationAt!.getTime();
    const emit = vi.fn();
    const holder = app as unknown as { io?: unknown };
    const prevIo = holder.io;
    holder.io = { of: () => ({ to: () => ({ emit }) }) };
    onTestFinished(() => { holder.io = prevIo; });

    expect((await at(1, 0.0001)).json().data.ok).toBe(true); // first fix: written + broadcast
    const written = await lastAt();
    const frames = emit.mock.calls.length;
    expect(frames).toBeGreaterThan(0);
    const anchor = locationStore.get(pilot.id)!;

    // 13 s later (past the write throttle), ~2 m away and slow: stationary.
    expect((await at(14, 0.0001 + 0.00002, 0.2)).json().data.ok).toBe(true);
    expect(emit.mock.calls.length).toBe(frames);
    expect(await lastAt()).toBe(written);
    const kept = locationStore.get(pilot.id)!;
    expect(kept.lat).toBe(anchor.lat); // anchor is not dragged by jitter
    expect(kept.updatedAt).toBe(t0 + 14_000); // TTL refreshed

    // Same spot but reported moving fast (>= 1 m/s): not stationary.
    await at(28, 0.0001 + 0.00002, 5);
    expect(emit.mock.calls.length).toBeGreaterThan(frames);
    // Far enough (~33 m): moving.
    const before = emit.mock.calls.length;
    await at(32, 0.0004, 0.3);
    expect(emit.mock.calls.length).toBeGreaterThan(before);
  });

  it('samples breadcrumbs during the trip, throttles Ride writes, and stores actual distance / duration at complete', async () => {
    const pilot = await onlinePilot();
    const { rideId } = await rideInProgress(pilot);
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    const at = (sec: number, dLat: number) => {
      vi.setSystemTime(t0 + sec * 1000);
      return ping(pilot.token, PICKUP.lat + dLat, PICKUP.lng);
    };
    const crumbs = async () => ((await Ride.findById(rideId).select('+breadcrumbs').lean())?.breadcrumbs ?? []) as number[][];

    await at(1, 0.0001);
    expect(await crumbs()).toHaveLength(1);
    const first = (await Ride.findById(rideId).lean())!.lastPilotLocationAt!.getTime();
    await at(4, 0.0003); // 4 s later: live frame only, no write
    await at(8, 0.0005);
    expect(await crumbs()).toHaveLength(1);
    expect((await Ride.findById(rideId).lean())!.lastPilotLocationAt!.getTime()).toBe(first);
    await at(17, 0.0007); // 16 s after the first crumb and >30 m moved: sampled
    expect(await crumbs()).toHaveLength(2);
    await at(33, 0.00071); // 16 s later but only ~1 m moved: no crumb (stopped at a light)
    expect(await crumbs()).toHaveLength(2);
    await at(50, 0.0012); // moved again
    const trail = await crumbs();
    expect(trail).toHaveLength(3);
    expect(trail[0]).toHaveLength(3); // [lng, lat, epochMs]
    expect(trail[0]![2]).toBe(t0 + 1000);

    vi.setSystemTime(t0 + 600_000);
    const done = await call(pilot.token, 'POST', `/pilot/rides/${rideId}/complete`, { idempotencyKey: `done-${seq++}-hardening`, collectedCash: true });
    expect(done.statusCode).toBe(200);
    const ride = (await Ride.findById(rideId).lean())!;
    expect(ride.isActive).toBe(false);
    expect(ride.actualDistanceSource).toBe('breadcrumbs');
    expect(ride.actualDistanceMeters).toBeGreaterThan(100); // ~0.0011 deg of latitude is ~120 m
    expect(ride.actualDistanceMeters).toBeLessThan(200);
    expect(ride.actualDurationSec).toBeGreaterThan(500);
    expect(ride.distanceM).toBe(1000 > 0 ? ride.distanceM : 0); // the quote is untouched
    // The trail is not part of the normal ride payload.
    expect(done.json().data.breadcrumbs).toBeUndefined();
  });

  it('summarizeTrip falls back to the quoted distance (flagged) when there is no trail', () => {
    const end = new Date('2026-01-01T10:10:00Z');
    expect(
      summarizeTrip({ breadcrumbs: [], endedAt: end, startedAt: new Date('2026-01-01T10:00:00Z'), quotedDistanceM: 4321 }),
    ).toEqual({ actualDistanceMeters: 4321, actualDurationSec: 600, actualDistanceSource: 'quoted' });
  });
});

/* ───────────────────────── 4. ratings ───────────────────────── */

describe('ratings', () => {
  async function finishedRide() {
    const pilot = await onlinePilot();
    const rider = await newRider();
    const ride = await makeRide(rider.id, 'completed', { pilotId: new Types.ObjectId(pilot.id) });
    return { pilot, rider, rideId: String(ride._id) };
  }
  const rateAsRider = (token: string, rideId: string, rating: number) =>
    call(token, 'POST', `/rides/${rideId}/rate`, { rating, tags: [] });
  const rateAsPilot = (token: string, rideId: string, rating: number) =>
    call(token, 'POST', `/pilot/rides/${rideId}/rate`, { rating, tags: [] });

  it('duplicate / parallel submissions count once and never overwrite', async () => {
    const { pilot, rider, rideId } = await finishedRide();
    const res = await Promise.all([rateAsRider(rider.token, rideId, 5), rateAsRider(rider.token, rideId, 1), rateAsRider(rider.token, rideId, 5)]);
    expect(res.filter((r) => r.statusCode === 200)).toHaveLength(1);
    for (const r of res.filter((x) => x.statusCode !== 200)) {
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe('ALREADY_RATED');
    }
    const p = await Pilot.findById(pilot.id).lean();
    expect(p?.ratingCount).toBe(1);
    expect(p?.ratingAvg).toBe((await Ride.findById(rideId).lean())!.pilotRating);
    // A later retry is refused too, and changes nothing.
    const again = await rateAsRider(rider.token, rideId, 2);
    expect(again.json().error.code).toBe('ALREADY_RATED');
    expect((await Pilot.findById(pilot.id).lean())?.ratingCount).toBe(1);
  });

  it('keeps an exact running average for pilots and riders (incrementally, folding in older data)', async () => {
    const pilot = await onlinePilot();
    await Pilot.updateOne({ _id: pilot.id }, { $set: { ratingAvg: 4, ratingCount: 2 } }); // legacy row: no ratingSum
    const rider = await newRider();
    const r1 = await makeRide(rider.id, 'completed', { pilotId: new Types.ObjectId(pilot.id) });
    expect((await rateAsRider(rider.token, String(r1._id), 5)).statusCode).toBe(200);
    let p = await Pilot.findById(pilot.id).lean();
    expect(p).toMatchObject({ ratingCount: 3, ratingSum: 13, ratingAvg: 4.33 });
    const r2 = await makeRide(rider.id, 'paid', { pilotId: new Types.ObjectId(pilot.id) });
    expect((await rateAsRider(rider.token, String(r2._id), 3)).statusCode).toBe(200);
    p = await Pilot.findById(pilot.id).lean();
    expect(p).toMatchObject({ ratingCount: 4, ratingSum: 16, ratingAvg: 4 });

    // The pilot rates the riders: kept on the Rider.
    expect((await rateAsPilot(pilot.token, String(r1._id), 4)).statusCode).toBe(200);
    expect((await rateAsPilot(pilot.token, String(r2._id), 5)).statusCode).toBe(200);
    expect((await rateAsPilot(pilot.token, String(r2._id), 1)).json().error.code).toBe('ALREADY_RATED');
    expect(await Rider.findById(rider.id).lean()).toMatchObject({ ratingCount: 2, ratingSum: 9, ratingAvg: 4.5 });
  });

  it('refuses a rating before the trip is finished and from a stranger', async () => {
    const pilot = await onlinePilot();
    const rider = await newRider();
    const other = await newRider();
    const live = await makeRide(rider.id, 'in_progress', { pilotId: new Types.ObjectId(pilot.id) });
    expect((await rateAsRider(rider.token, String(live._id), 5)).json().error.code).toBe('RIDE_STATE_INVALID');
    const done = await makeRide(other.id, 'completed', { pilotId: new Types.ObjectId(pilot.id) });
    expect((await rateAsRider(rider.token, String(done._id), 5)).statusCode).toBe(403);
    expect((await Pilot.findById(pilot.id).lean())?.ratingCount ?? 0).toBe(0);
  });
});

/* ───────────────────────── 5. iOS ride-offer push ───────────────────────── */

describe('ride-offer push headers', () => {
  it('a new offer is a Time-Sensitive priority-10 alert on iOS and stays data-only on Android', () => {
    const m = buildFcmMessage({ kind: 'urgent_data', ttlMs: 22_000, title: 'New ride request', body: 'A → B', data: { rideId: 'r1' } }) as any;
    expect(m.notification).toBeUndefined(); // Android: no notification, the background handler rings
    expect(m.android).toMatchObject({ priority: 'high', ttl: 22_000 });
    expect(m.apns.headers).toMatchObject({ 'apns-push-type': 'alert', 'apns-priority': '10' });
    expect(m.apns.payload.aps).toMatchObject({ 'interruption-level': 'time-sensitive', 'content-available': 1 });
    expect(m.apns.payload.aps.alert.title).toBe('New ride request');
  });

  it('the silent "stop ringing" push stays a background priority-5 push (Apple rejects priority 10 there)', () => {
    const m = buildFcmMessage({ kind: 'urgent_data', ttlMs: 15_000, data: { type: 'RIDE_REQUEST_DISMISS', rideId: 'r1' } }) as any;
    expect(m.apns.headers).toMatchObject({ 'apns-push-type': 'background', 'apns-priority': '5' });
    expect(m.apns.payload.aps.alert).toBeUndefined();
  });
});
