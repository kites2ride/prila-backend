import { describe, expect, it } from 'vitest';
import { app, setupTestApp } from './helpers.js';
import { Pilot } from '../src/modules/auth/model.js';
import { City, FareRule } from '../src/modules/app/model.js';
import { Ride } from '../src/modules/rides/model.js';
import { PilotWallet } from '../src/modules/ledger/model.js';
import { locationStore } from '../src/modules/dispatch/locationStore.js';
import { ingestPilotLocation } from '../src/modules/dispatch/intake.js';
import { computeWaitingCharge } from '../src/modules/rides/fare.js';
import { backfillWaitingFields } from '../src/modules/rides/fareDefaults.js';

setupTestApp();

const PICKUP = { lat: 17.9689, lng: 79.5941 };
const NEAR = { lat: PICKUP.lat + 0.0009, lng: PICKUP.lng }; // ~100 m
const FAR = { lat: PICKUP.lat + 0.0018, lng: PICKUP.lng }; // ~200 m

let ip = 1;
async function login(phone: string, kind: 'customer' | 'pilot') {
  const otp = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/request', payload: { phone, app: kind }, remoteAddress: `10.7.0.${ip++ & 255}` });
  const verify = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/otp/verify',
    payload: { phone, app: kind, code: otp.json().data.debugCode },
    remoteAddress: `10.7.1.${ip++ & 255}`,
  });
  return { token: verify.json().data.accessToken as string, id: verify.json().data.userId as string };
}
const auth = (t: string) => ({ authorization: `Bearer ${t}` });

/** A booked 5000-paise ride (no commission-free parts) with `pilot` assigned and heading to pickup. */
async function assignedRide(n: number, rule: Record<string, number> = {}) {
  const city = await City.findOne();
  await FareRule.findOneAndUpdate(
    { cityId: city!._id, serviceType: 'bike' },
    {
      cityId: city!._id,
      serviceType: 'bike',
      version: 1,
      baseFarePaise: 5000,
      perKmPaise: 0,
      perMinutePaise: 0,
      minimumFarePaise: 5000,
      nightMultiplier: 1,
      surgeMultiplier: 1,
      waitingPerMinutePaise: 100,
      freeWaitSeconds: 180,
      maxWaitingPaise: 3000,
      cancellationFeePaise: 0,
      platformFeePaise: 0,
      ...rule,
    },
    { upsert: true },
  );
  const rider = await login(`9000010${String(n).padStart(2, "0")}1`, 'customer');
  const pilot = await login(`9000010${String(n).padStart(2, "0")}2`, 'pilot');
  await Pilot.updateOne(
    { _id: pilot.id },
    {
      $set: {
        online: true,
        idle: true,
        kycStatus: 'approved',
        vehicleType: 'bike',
        vehicleNumber: `TS09WT00${n}`,
        location: { type: 'Point', coordinates: [PICKUP.lng, PICKUP.lat] },
      },
    },
  );
  const estimate = await app.inject({
    method: 'POST',
    url: '/api/v1/rides/estimate',
    headers: auth(rider.token),
    payload: {
      serviceType: 'bike',
      cityId: String(city!._id),
      pickup: { ...PICKUP, name: 'A' },
      drop: { lat: 17.97, lng: 79.6, name: 'B' },
    },
  });
  const book = await app.inject({
    method: 'POST',
    url: '/api/v1/rides',
    headers: auth(rider.token),
    payload: { quoteId: estimate.json().data.quoteId, idempotencyKey: `idem-wt-${n}`, paymentMethod: 'cash' },
  });
  expect(book.statusCode).toBe(200);
  const rideId = book.json().data.id as string;
  await Ride.updateOne({ _id: rideId }, { $set: { pilotId: pilot.id, status: 'pilot_arriving' } });
  return { rider, pilot, rideId };
}

/**
 * "Arrived" trusts only the SERVER-tracked location, so `where` is set through the real GPS ingest (not the request
 * body). With no `where`, whatever the server already knows is used.
 */
const arrive = async (t: { pilot: { token: string; id: string }; rideId: string }, where?: { lat: number; lng: number }) => {
  if (where) {
    locationStore.remove(t.pilot.id);
    expect((await ingestPilotLocation(t.pilot.id, { lat: where.lat, lng: where.lng }, { forceOnline: true })).ok).toBe(true);
  }
  return app.inject({ method: 'POST', url: `/api/v1/pilot/rides/${t.rideId}/arrived`, headers: auth(t.pilot.token) });
};

async function startRide(t: Awaited<ReturnType<typeof assignedRide>>) {
  const view = await app.inject({ method: 'GET', url: `/api/v1/rides/${t.rideId}`, headers: auth(t.rider.token) });
  return app.inject({
    method: 'POST',
    url: `/api/v1/pilot/rides/${t.rideId}/start`,
    headers: auth(t.pilot.token),
    payload: { otp: view.json().data.startOtp, idempotencyKey: `idem-start-${t.rideId}` },
  });
}
const complete = (t: Awaited<ReturnType<typeof assignedRide>>) =>
  app.inject({
    method: 'POST',
    url: `/api/v1/pilot/rides/${t.rideId}/complete`,
    headers: auth(t.pilot.token),
    payload: { idempotencyKey: `idem-done-${t.rideId}`, collectedCash: true },
  });

/** Pretend the pilot has been waiting `sec` seconds already. */
const backdateArrival = (rideId: string, sec: number) =>
  Ride.updateOne({ _id: rideId }, { $set: { arrivedAt: new Date(Date.now() - sec * 1000) } });

describe('arrival geofence', () => {
  it('rejects a pilot more than 150 m from pickup', async () => {
    const t = await assignedRide(1);
    const res = await arrive(t, FAR);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('PILOT_TOO_FAR_FROM_PICKUP');
    expect(res.json().error.message).toBe('Move closer to the pickup point to mark arrived');
    expect((await Ride.findById(t.rideId))!.status).toBe('pilot_arriving');
  });

  it('accepts within 150 m, stores arrivedAt + snapshots, and a re-tap does not move arrivedAt', async () => {
    const t = await assignedRide(2);
    const res = await arrive(t, NEAR);
    expect(res.statusCode, res.body).toBe(200);
    const d = res.json().data;
    expect(d.status).toBe('pilot_arrived');
    expect(d.arrivedAt).toBeTruthy();
    expect(d.freeWaitSeconds).toBe(180);
    expect(d.waitingPerMinutePaise).toBe(100);
    expect(d.waitingSeconds).toBeNull();
    const first = (await Ride.findById(t.rideId))!;
    expect(first.maxWaitingPaise).toBe(3000);
    expect(first.timeline.some((x) => x.to === 'pilot_arrived')).toBe(true);

    const again = await arrive(t, FAR); // even a far re-tap is a no-op answer
    expect(again.statusCode).toBe(200);
    expect(new Date(again.json().data.arrivedAt).getTime()).toBe(first.arrivedAt!.getTime());
    expect((await Ride.findById(t.rideId))!.timeline.filter((x) => x.to === 'pilot_arrived')).toHaveLength(1);
  });

  it('works with no body at all (empty and empty-JSON) by using the live location', async () => {
    const t = await assignedRide(3);
    // No location anywhere -> a distinct error.
    locationStore.remove?.(t.pilot.id);
    const none = await arrive(t);
    expect(none.statusCode).toBe(400);
    expect(none.json().error.code).toBe('PILOT_LOCATION_STALE');

    await Ride.updateOne({ _id: t.rideId }, { $set: { lastPilotLocation: { type: 'Point', coordinates: [FAR.lng, FAR.lat] }, lastPilotLocationAt: new Date() } });
    expect((await arrive(t)).json().error.code).toBe('PILOT_TOO_FAR_FROM_PICKUP');

    await Ride.updateOne({ _id: t.rideId }, { $set: { lastPilotLocation: { type: 'Point', coordinates: [NEAR.lng, NEAR.lat] }, lastPilotLocationAt: new Date() } });
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/pilot/rides/${t.rideId}/arrived`,
      headers: { ...auth(t.pilot.token), 'content-type': 'application/json' },
      payload: '',
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.status).toBe('pilot_arrived');
  });
});

describe('waiting charge maths', () => {
  it('is 0 inside the free grace and exact after it', () => {
    const startedAt = new Date('2026-01-01T10:10:00Z');
    const mk = (sec: number) =>
      computeWaitingCharge({ arrivedAt: new Date(startedAt.getTime() - sec * 1000), startedAt, freeWaitSeconds: 180, waitingPerMinutePaise: 100, maxWaitingPaise: 3000 });
    expect(mk(120).waitingPaise).toBe(0);
    expect(mk(180).waitingPaise).toBe(0);
    expect(mk(480)).toEqual({ elapsedSec: 480, billableSec: 300, waitingPaise: 500 });
    expect(mk(100_000).waitingPaise).toBe(3000); // cap
    expect(computeWaitingCharge({ arrivedAt: null, startedAt, freeWaitSeconds: 0, waitingPerMinutePaise: 100, maxWaitingPaise: 3000 }).waitingPaise).toBe(0);
  });

  it('backfills the defaults on legacy fare rules only', async () => {
    const city = await City.findOne();
    await FareRule.collection.updateOne({ cityId: city!._id, serviceType: 'bike' }, { $unset: { freeWaitSeconds: 1, maxWaitingPaise: 1 }, $set: { waitingPerMinutePaise: 70 } }, { upsert: true });
    await backfillWaitingFields(city!._id);
    const r = (await FareRule.findOne({ cityId: city!._id, serviceType: 'bike' }).lean())!;
    expect(r.freeWaitSeconds).toBe(180);
    expect(r.maxWaitingPaise).toBe(3000);
    expect(r.waitingPerMinutePaise).toBe(70);
  });
});

describe('start adds the waiting charge', () => {
  it('charges nothing inside the free grace', async () => {
    const t = await assignedRide(4);
    await arrive(t, NEAR);
    await backdateArrival(t.rideId, 120);
    const res = await startRide(t);
    expect(res.statusCode, res.body).toBe(200);
    const d = res.json().data;
    expect(d.fare.waitingPaise).toBe(0);
    expect(d.fareTotalPaise).toBe(5000);
    expect(d.waitingSeconds).toBeGreaterThanOrEqual(120);
  });

  it('charges 100/min after 180 s free: 480 s elapsed -> 500 paise, and a retried start does not add twice', async () => {
    const t = await assignedRide(5);
    await arrive(t, NEAR);
    await backdateArrival(t.rideId, 480);
    const res = await startRide(t);
    expect(res.statusCode, res.body).toBe(200);
    const d = res.json().data;
    expect(d.fare.waitingPaise).toBe(500);
    expect(d.fareTotalPaise).toBe(5500);
    expect(d.fare.totalPaise).toBe(5500);
    expect(d.waitingSeconds).toBeGreaterThanOrEqual(480);
    expect(d.waitingSeconds).toBeLessThan(485);

    const retry = await startRide(t);
    expect(retry.statusCode).toBeGreaterThanOrEqual(400); // no longer startable; nothing changes
    const after = (await Ride.findById(t.rideId))!;
    expect(after.fareTotalPaise).toBe(5500);
    expect(after.fare!.waitingPaise).toBe(500);
  });

  it('caps the charge at maxWaitingPaise', async () => {
    const t = await assignedRide(6, { maxWaitingPaise: 300 });
    await arrive(t, NEAR);
    await backdateArrival(t.rideId, 3600);
    const d = (await startRide(t)).json().data;
    expect(d.fare.waitingPaise).toBe(300);
    expect(d.fareTotalPaise).toBe(5300);
  });

  it('uses the snapshot, not later rule edits; legacy rides without arrivedAt pay nothing', async () => {
    const t = await assignedRide(7);
    await arrive(t, NEAR);
    await FareRule.updateOne({ serviceType: 'bike' }, { $set: { waitingPerMinutePaise: 5000, freeWaitSeconds: 0 } });
    await backdateArrival(t.rideId, 480);
    expect((await startRide(t)).json().data.fare.waitingPaise).toBe(500);

    const old = await assignedRide(8);
    await Ride.updateOne({ _id: old.rideId }, { $set: { status: 'pilot_arrived' } }); // arrived before this feature existed
    const d = (await startRide(old)).json().data;
    expect(d.fareTotalPaise).toBe(5000);
    expect(d.waitingSeconds).toBeNull();
  });
});

describe('settlement with waiting', () => {
  // Commission in tests: 15% of the commission base, platform fee 0 here.
  it('cash ride: waiting is commission-free, pilotNetPaise = base net + waiting, dues = commission only', async () => {
    const t = await assignedRide(9);
    await arrive(t, NEAR);
    await backdateArrival(t.rideId, 480);
    await startRide(t);
    expect((await complete(t)).statusCode).toBe(200);

    const ride = (await Ride.findById(t.rideId))!;
    const commissionOnBase = Math.round(5000 * 0.15);
    const baseNet = 5000 - commissionOnBase;
    expect(ride.fareTotalPaise).toBe(5500);
    expect(ride.commissionPaise).toBe(commissionOnBase);
    expect(ride.pilotNetPaise).toBe(baseNet + 500);
    const wallet = (await PilotWallet.findOne({ pilotId: t.pilot.id }))!;
    expect(wallet.lifetimeGrossPaise).toBe(5500);
    expect(wallet.lifetimeNetPaise).toBe(baseNet + 500);
    expect(wallet.duesPaise).toBe(commissionOnBase); // rider paid 5500 cash; pilot keeps net, owes commission only
    expect(wallet.duesPaise + wallet.lifetimeNetPaise).toBe(5500);
  });

  it('coupon ride: discount applies to the base fare only, waiting still goes 100% to the pilot', async () => {
    const t = await assignedRide(10);
    // A Rs 10 coupon as booking would have left it.
    await Ride.updateOne(
      { _id: t.rideId },
      { $set: { discountPaise: 1000, 'fare.discountPaise': 1000, fareTotalPaise: 4000, 'fare.totalPaise': 4000, originalFarePaise: 5000, finalFarePaise: 4000 } },
    );
    await arrive(t, NEAR);
    await backdateArrival(t.rideId, 480);
    await startRide(t);
    expect((await Ride.findById(t.rideId))!.fareTotalPaise).toBe(4500);
    expect((await complete(t)).statusCode).toBe(200);

    const ride = (await Ride.findById(t.rideId))!;
    const commissionOnBase = Math.round(5000 * 0.15);
    expect(ride.pilotNetPaise).toBe(5000 - commissionOnBase + 500);
    const wallet = (await PilotWallet.findOne({ pilotId: t.pilot.id }))!;
    // Discount (1000) exceeds Prila's cut (750): no dues, Prila owes the pilot the 250 difference.
    expect(wallet.duesPaise).toBe(0);
    expect(wallet.balancePaise).toBe(1000 - commissionOnBase);
    expect(4500 + wallet.balancePaise).toBe(ride.pilotNetPaise); // cash held + owed = net
  });
});
