import { describe, expect, it } from 'vitest';
import { City, FareRule } from '../src/modules/app/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { ingestPilotLocation, locationStore } from '../src/modules/dispatch/index.js';
import { LedgerEntry, PilotWallet } from '../src/modules/ledger/model.js';
import { Ride, RideQuote } from '../src/modules/rides/model.js';
import { sweepStaleRides } from '../src/modules/rides/sweeper.js';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';

setupTestApp();

let seq = 0;
const PICKUP = { lat: 17.9689, lng: 79.5941, name: 'Hanamkonda Chowrasta' };
const DROP = { lat: 17.97, lng: 79.6, name: 'Warangal Fort' };

function call(token: string, method: 'GET' | 'POST', url: string, payload?: object) {
  return app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload });
}

async function fares() {
  const city = await City.findOne();
  for (const serviceType of ['bike', 'parcel'] as const) {
    await FareRule.findOneAndUpdate(
      { cityId: city!._id, serviceType },
      {
        cityId: city!._id, serviceType, version: 1, baseFarePaise: 5000, perKmPaise: 0, perMinutePaise: 0,
        minimumFarePaise: 5000, nightMultiplier: 1, surgeMultiplier: 1, waitingPerMinutePaise: 0,
        cancellationFeePaise: 2000, platformFeePaise: 0,
      },
      { upsert: true },
    );
  }
  return city!;
}

async function onlinePilot(name: string, vehicleNumber: string) {
  const city = await City.findOne();
  const p = await Pilot.create({
    phone: `96${String(10_000_000 + seq++).slice(1)}`, status: 'active', name, vehicleType: 'bike', vehicleNumber,
    kycStatus: 'approved', cityId: city!._id,
  });
  const token = app.jwt.sign({ sub: String(p._id), typ: 'pilot' });
  const res = await call(token, 'POST', '/pilot/online', { online: true, lat: PICKUP.lat, lng: PICKUP.lng });
  expect(res.statusCode).toBe(200);
  return { id: String(p._id), token };
}

async function newRider() {
  const r = await Rider.create({ ...DONE_PROFILE, phone: `97${String(10_000_000 + seq++).slice(1)}`, name: 'Sita Sender' });
  return { id: String(r._id), token: app.jwt.sign({ sub: String(r._id), typ: 'access' }) };
}

async function quoteFor(riderToken: string, serviceType: 'bike' | 'parcel' = 'bike') {
  const city = await fares();
  const est = await call(riderToken, 'POST', '/rides/estimate', { serviceType, pickup: PICKUP, drop: DROP, cityId: String(city._id) });
  expect(est.statusCode).toBe(200);
  return est.json().data.quoteId as string;
}

const book = (token: string, quoteId: string, key: string, payAt?: 'pickup' | 'drop') =>
  call(token, 'POST', '/rides', { quoteId, idempotencyKey: key, paymentMethod: 'cash', ...(payAt ? { payAt } : {}) });

/** A booked ride that has been accepted, arrived and started by `pilot`; returns ids ready for complete(). */
async function rideInProgress(pilot: { id: string; token: string }) {
  const rider = await newRider();
  const quoteId = await quoteFor(rider.token);
  const b = await book(rider.token, quoteId, `book-${seq++}-integrity`);
  expect(b.statusCode).toBe(200);
  const rideId = b.json().data.id as string;
  const otp = b.json().data.startOtp as string;
  expect((await call(pilot.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: `acc-${seq++}-integrity` })).statusCode).toBe(200);
  await call(pilot.token, 'POST', `/pilot/rides/${rideId}/arrived`);
  expect((await call(pilot.token, 'POST', `/pilot/rides/${rideId}/start`, { otp, idempotencyKey: `st-${seq++}-integrity` })).statusCode).toBe(200);
  return { rideId, rider };
}

const complete = (pilot: { token: string }, rideId: string) =>
  call(pilot.token, 'POST', `/pilot/rides/${rideId}/complete`, { idempotencyKey: `done-${seq++}-integrity`, collectedCash: true });

/* ───────────────────────── #4 / #8: settlement ───────────────────────── */

describe('settlement is exactly-once and complete() is retry-safe', () => {
  it('two simultaneous complete() calls credit the pilot once', async () => {
    const pilot = await onlinePilot('Ravi', 'TS03AB1001');
    const { rideId } = await rideInProgress(pilot);

    const [a, b] = await Promise.all([complete(pilot, rideId), complete(pilot, rideId)]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);

    const wallet = await PilotWallet.findOne({ pilotId: pilot.id });
    expect(wallet?.lifetimeTrips).toBe(1);
    expect(await LedgerEntry.countDocuments({ rideId, type: 'pilot_net' })).toBe(1);
    expect(await LedgerEntry.countDocuments({ rideId, type: 'ride_gross' })).toBe(1);
    const dues = wallet!.duesPaise;
    expect(dues).toBeGreaterThan(0);

    // And again later (a retry after a flaky connection): still 200, nothing changes.
    expect((await complete(pilot, rideId)).statusCode).toBe(200);
    const after = await PilotWallet.findOne({ pilotId: pilot.id });
    expect(after?.lifetimeTrips).toBe(1);
    expect(after?.duesPaise).toBe(dues);
  });

  it('retries settlement when the ride was completed but never settled', async () => {
    const pilot = await onlinePilot('Kiran', 'TS03AB1002');
    const { rideId } = await rideInProgress(pilot);
    // Simulate a crash right after the status change: completed + paid, but no settlement yet.
    await Ride.updateOne({ _id: rideId }, { $set: { status: 'completed', paymentStatus: 'paid' } });
    expect(await PilotWallet.findOne({ pilotId: pilot.id })).toBeNull();

    const res = await complete(pilot, rideId);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe('paid');
    const ride = await Ride.findById(rideId).lean();
    expect(ride?.pilotNetPaise).toBeGreaterThan(0);
    expect((await PilotWallet.findOne({ pilotId: pilot.id }))?.lifetimeTrips).toBe(1);
  });
});

/* ───────────────────────── #5: booking ───────────────────────── */

describe('booking is atomic', () => {
  it('a double-tapped Book (same idempotency key) returns the same ride, once', async () => {
    await onlinePilot('Ravi', 'TS03AB1003');
    const rider = await newRider();
    const quoteId = await quoteFor(rider.token);
    const [a, b] = await Promise.all([book(rider.token, quoteId, 'same-key-integrity'), book(rider.token, quoteId, 'same-key-integrity')]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(a.json().data.id).toBe(b.json().data.id);
    expect(await Ride.countDocuments({ riderId: rider.id })).toBe(1);
    expect((await RideQuote.findOne({ quoteId }))?.usedAt).toBeTruthy();
  });

  it('two different taps cannot both spend one quote', async () => {
    await onlinePilot('Kiran', 'TS03AB1004');
    const rider = await newRider();
    const quoteId = await quoteFor(rider.token);
    const res = await Promise.all([book(rider.token, quoteId, 'key-one-integrity'), book(rider.token, quoteId, 'key-two-integrity')]);
    expect(res.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(await Ride.countDocuments({ riderId: rider.id })).toBe(1);
  });

  it('the database refuses a second ride for the same (rider, idempotency key)', async () => {
    const rider = await newRider();
    const base = {
      status: 'cancelled_by_rider', riderId: rider.id, serviceType: 'bike', quoteId: 'q1', distanceM: 1, durationSec: 1,
      pickup: { location: { type: 'Point', coordinates: [79, 17] } }, drop: { location: { type: 'Point', coordinates: [79, 17] } },
      idempotencyKey: 'dup-integrity',
    };
    await Ride.create(base as never);
    await Ride.init();
    await expect(Ride.create({ ...base, quoteId: 'q2' } as never)).rejects.toMatchObject({ code: 11000 });
  });

  it('a sweeper frees riders stuck in a dead search or a half-made booking', async () => {
    // One rider per ride: the database now allows only ONE live ride per rider (see the live-ride index tests).
    const old = new Date(Date.now() - 10 * 60_000);
    const mk = async (status: string, extra: object) => ({
      status, riderId: (await newRider()).id, serviceType: 'bike', quoteId: `q-${seq++}`, distanceM: 1, durationSec: 1,
      pickup: { location: { type: 'Point', coordinates: [79, 17] } }, drop: { location: { type: 'Point', coordinates: [79, 17] } }, ...extra,
    });
    const searching = await Ride.create((await mk('searching', { searchExpiresAt: old })) as never);
    const requested = await Ride.create((await mk('requested', {})) as never);
    await Ride.collection.updateOne({ _id: requested._id }, { $set: { createdAt: old } }); // createdAt is immutable through the model
    const fresh = await Ride.create((await mk('searching', { searchExpiresAt: new Date(Date.now() + 60_000) })) as never);

    const out = await sweepStaleRides(undefined);
    expect(out).toEqual({ noPilot: 1, cancelled: 1, staleActive: 0, settled: 0 });
    expect((await Ride.findById(searching._id))?.status).toBe('no_pilot_found');
    expect((await Ride.findById(requested._id))?.status).toBe('cancelled_by_system');
    expect((await Ride.findById(fresh._id))?.status).toBe('searching'); // a live search is left alone
  });
});

/* ───────────────────────── zombie rides after a pilot was assigned ───────────────────────── */

describe('sweeper cleans up silent assigned / started rides', () => {
  const ago = (min: number) => new Date(Date.now() - min * 60_000);
  async function rideAt(status: 'pilot_assigned' | 'in_progress', pilotId: string, minutesAgo: number) {
    const rider = await newRider();
    const ride = await Ride.create({
      status, riderId: rider.id, pilotId, serviceType: 'bike', quoteId: `q-${seq++}`, distanceM: 1, durationSec: 1,
      cityId: (await City.findOne())!._id, startOtpHash: 'x',
      pickup: { location: { type: 'Point', coordinates: [79.5941, 17.9689] } }, drop: { location: { type: 'Point', coordinates: [79.6, 17.97] } },
    } as never);
    await Ride.collection.updateOne({ _id: ride._id }, { $set: { updatedAt: ago(minutesAgo) } }); // bypass timestamps
    return ride._id;
  }

  it('cancels a 65-minute-old pilot_assigned ride at no fee and frees the pilot; leaves a 2-hour in_progress ride alone', async () => {
    const stalePilot = await onlinePilot('Gone', 'TS03AB2001');
    const tripPilot = await onlinePilot('Long', 'TS03AB2002');
    // Neither pilot is pinging: both live entries are old (the app is dead / GPS off).
    for (const id of [stalePilot.id, tripPilot.id]) {
      locationStore.upsert({ ...locationStore.get(id)!, updatedAt: Date.now() - 3 * 3_600_000 });
    }
    const zombie = await rideAt('pilot_assigned', stalePilot.id, 65);
    const longTrip = await rideAt('in_progress', tripPilot.id, 120);

    const out = await sweepStaleRides(app);
    expect(out.staleActive).toBe(1);

    const cancelled = await Ride.findById(zombie).lean();
    expect(cancelled?.status).toBe('cancelled_by_system');
    expect(cancelled?.cancelReasonCode).toBe('stale_pre_pickup');
    expect(cancelled?.cancellationFeePaise ?? 0).toBe(0);
    expect(cancelled?.timeline?.at(-1)?.actor).toBe('system');
    expect((await Pilot.findById(stalePilot.id).lean())?.idle).toBe(true);
    expect(locationStore.get(stalePilot.id)?.status).toBe('idle');

    expect((await Ride.findById(longTrip).lean())?.status).toBe('in_progress');
  });

  it('cancels an in_progress ride after the in-trip silence window (default 3 h)', async () => {
    const pilot = await onlinePilot('Ghost', 'TS03AB2003');
    locationStore.upsert({ ...locationStore.get(pilot.id)!, updatedAt: Date.now() - 8 * 3_600_000 });
    const old = await rideAt('in_progress', pilot.id, 7 * 60);
    const out = await sweepStaleRides(app);
    expect(out.staleActive).toBe(1);
    const r = await Ride.findById(old).lean();
    expect(r?.status).toBe('cancelled_by_system');
    expect(r?.cancelReasonCode).toBe('stale_in_progress');
  });

  it('keeps a quiet ride whose pilot is still sending GPS', async () => {
    const pilot = await onlinePilot('Alive', 'TS03AB2004'); // fresh live entry from going online
    const id = await rideAt('pilot_assigned', pilot.id, 90);
    expect((await sweepStaleRides(app)).staleActive).toBe(0);
    expect((await Ride.findById(id).lean())?.status).toBe('pilot_assigned');
  });
});

/* ───────────────────────── #6: offers ───────────────────────── */

describe('only the open offer can be accepted or skipped', () => {
  async function searchingRide(extra: object) {
    const rider = await newRider();
    return Ride.create({
      status: 'searching', riderId: rider.id, serviceType: 'bike', quoteId: `q-${seq++}`, distanceM: 1000, durationSec: 100,
      fareTotalPaise: 5000, fare: { totalPaise: 5000 }, cityId: (await City.findOne())!._id,
      pickup: { location: { type: 'Point', coordinates: [79.5941, 17.9689] } }, drop: { location: { type: 'Point', coordinates: [79.6, 17.97] } },
      startOtpHash: 'x', ...extra,
    } as never);
  }

  it('a pilot offered earlier (history) is not in the current offer', async () => {
    const p1 = await onlinePilot('Old', 'TS03AB1005');
    const p2 = await onlinePilot('Now', 'TS03AB1006');
    const future = new Date(Date.now() + 20_000);
    const ride = await searchingRide({
      offeredPilotIds: [p1.id, p2.id], currentBatchPilotIds: [p2.id], acceptDeadlineAt: future,
    });
    const id = String(ride._id);
    const late = await call(p1.token, 'POST', `/pilot/rides/${id}/accept`, { idempotencyKey: 'late-integrity-1' });
    expect(late.statusCode).toBe(409);
    expect(late.json().error.code).toBe('OFFER_NOT_FOR_YOU');
    expect((await call(p1.token, 'GET', '/pilot/rides/offers')).json().data.items).toHaveLength(0);
    const mine = (await call(p2.token, 'GET', '/pilot/rides/offers')).json().data.items;
    expect(mine.map((r: { id: string }) => r.id)).toEqual([id]);
    expect(typeof mine[0].pilotNetPaise).toBe('number'); // "you earn" for the offer card
    expect((await call(p2.token, 'POST', `/pilot/rides/${id}/accept`, { idempotencyKey: 'win-integrity-1' })).statusCode).toBe(200);
    expect((await Ride.findById(id))?.currentBatchPilotIds).toHaveLength(0);
  });

  it('an expired or deadline-less offer is never open', async () => {
    const p = await onlinePilot('Slow', 'TS03AB1007');
    const expired = await searchingRide({ offeredPilotIds: [p.id], currentBatchPilotIds: [p.id], acceptDeadlineAt: new Date(Date.now() - 1000) });
    const noDeadline = await searchingRide({ offeredPilotIds: [p.id], currentBatchPilotIds: [p.id], acceptDeadlineAt: null });
    expect((await call(p.token, 'GET', '/pilot/rides/offers')).json().data.items).toHaveLength(0);
    const e = await call(p.token, 'POST', `/pilot/rides/${expired._id}/accept`, { idempotencyKey: 'exp-integrity-1' });
    expect(e.json().error.code).toBe('OFFER_EXPIRED');
    const n = await call(p.token, 'POST', `/pilot/rides/${noDeadline._id}/accept`, { idempotencyKey: 'nodl-integrity-1' });
    expect(n.statusCode).toBe(409);
  });

  it('skip only works inside the open offer, and releases the pilot', async () => {
    const p1 = await onlinePilot('Skipper', 'TS03AB1008');
    const outsider = await onlinePilot('Outsider', 'TS03AB1009');
    const ride = await searchingRide({
      offeredPilotIds: [p1.id, outsider.id], currentBatchPilotIds: [p1.id], acceptDeadlineAt: new Date(Date.now() + 20_000),
    });
    const id = String(ride._id);
    locationStore.setStatus(p1.id, 'offered', { offerRideId: id });
    expect((await call(outsider.token, 'POST', `/pilot/rides/${id}/skip`, {})).statusCode).toBe(409);
    expect((await call(p1.token, 'POST', `/pilot/rides/${id}/skip`, {})).statusCode).toBe(200);
    expect(locationStore.get(p1.id)?.status).toBe('idle');
    expect((await Ride.findById(id))?.currentBatchPilotIds).toHaveLength(0);
    expect((await call(p1.token, 'POST', `/pilot/rides/${id}/skip`, {})).statusCode).toBe(200); // repeat tap is fine
  });
});

/* ───────────────────────── #12 / busy pilots / double cancel ───────────────────────── */

describe('a pilot on a trip is never made idle', () => {
  it('a fresh live entry (restart / GPS gap) is restored as on_ride from the database', async () => {
    const pilot = await onlinePilot('Busy', 'TS03AB1010');
    const { rideId } = await rideInProgress(pilot);
    locationStore.remove(pilot.id); // what a restart or a stale sweep does
    const r = await ingestPilotLocation(pilot.id, { lat: PICKUP.lat, lng: PICKUP.lng });
    expect(r.ok).toBe(true);
    expect(locationStore.get(pilot.id)?.status).toBe('on_ride');
    expect(locationStore.get(pilot.id)?.offerRideId).toBe(rideId);
  });

  it('the stale sweep keeps on_ride pilots', async () => {
    const pilot = await onlinePilot('Gap', 'TS03AB1011');
    await rideInProgress(pilot);
    const live = locationStore.get(pilot.id)!;
    locationStore.upsert({ ...live, updatedAt: Date.now() - 3_600_000 });
    expect(locationStore.sweepStale(60_000, Date.now(), (p) => p.status === 'on_ride')).toEqual([]);
    expect(locationStore.get(pilot.id)).toBeTruthy();
    expect(locationStore.sweepStale(60_000, Date.now())).toEqual([pilot.id]); // without the guard it would be dropped
  });
});

describe('pilot cancel is guarded', () => {
  it('a double tap flags the pilot once', async () => {
    const pilot = await onlinePilot('Tapper', 'TS03AB1012');
    const rider = await newRider();
    const quoteId = await quoteFor(rider.token, 'parcel');
    const b = await book(rider.token, quoteId, `book-${seq++}-integrity`, 'pickup');
    const rideId = b.json().data.id as string;
    expect((await call(pilot.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: `acc-${seq++}-integrity` })).statusCode).toBe(200);
    const cancel = () => call(pilot.token, 'POST', `/pilot/rides/${rideId}/cancel`, { reasonCode: 'sender_refused_payment' });
    const res = await Promise.all([cancel(), cancel()]);
    expect(res.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect((await Pilot.findById(pilot.id).lean())?.cancelCount).toBe(1);
  });
});
