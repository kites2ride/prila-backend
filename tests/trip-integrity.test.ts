import { Types } from 'mongoose';
import { describe, expect, it } from 'vitest';
import { ConfigSingleton } from '../src/modules/app/model.js';
import { Pilot } from '../src/modules/auth/model.js';
import { ingestPilotLocation } from '../src/modules/dispatch/intake.js';
import { locationStore } from '../src/modules/dispatch/locationStore.js';
import { FraudFlag } from '../src/modules/fraud/model.js';
import { LedgerEntry } from '../src/modules/ledger/model.js';
import { settleRideCompletion } from '../src/modules/ledger/service.js';
import { ReferralRecord } from '../src/modules/referrals/model.js';
import { Ride } from '../src/modules/rides/model.js';
import { configCache } from '../src/lib/cache.js';
import { setupTestApp } from './helpers.js';
import { call, completeRide, DROP, newPilot, newRider, PICKUP, runRide, seedRideDoc, setFare } from './flow.js';

setupTestApp();

async function enableIntegrity(over: object = {}) {
  const doc = await ConfigSingleton.findOne({ key: 'dispatch' });
  await ConfigSingleton.updateOne(
    { key: 'dispatch' },
    { $set: { value: { ...(doc!.value as object), minTripDurationSec: 60, minTripMovementM: 100, ...over } } },
  );
  configCache.clear();
}

/** The pilot drove there over the last 10 minutes (a jump from the last known spot is refused, live entry or not). */
const moveTo = async (pilotId: string, lat: number, lng: number) => {
  locationStore.remove(pilotId);
  await Pilot.updateOne({ _id: pilotId }, { $set: { lastLocationAt: new Date(Date.now() - 10 * 60_000) } });
  expect((await ingestPilotLocation(pilotId, { lat, lng }, { forceOnline: true })).ok).toBe(true);
};

describe('arrived uses the server-tracked location only', () => {
  it('ignores body coordinates: far server location + near body coords is rejected', async () => {
    const rider = await newRider();
    const pilot = await newPilot();
    await setFare();
    const { rideId } = await runRide(rider, pilot, 'accepted');
    await moveTo(pilot.id, PICKUP.lat + 0.01, PICKUP.lng); // ~1.1 km away
    const res = await call(pilot.token, 'POST', `/pilot/rides/${rideId}/arrived`, { lat: PICKUP.lat, lng: PICKUP.lng });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('PILOT_TOO_FAR_FROM_PICKUP');
    expect((await Ride.findById(rideId))!.status).toBe('pilot_arriving');
  });

  it('near server location + far body coords is accepted (body is only an ignored hint)', async () => {
    const rider = await newRider();
    const pilot = await newPilot();
    const { rideId } = await runRide(rider, pilot, 'accepted');
    await moveTo(pilot.id, PICKUP.lat + 0.0005, PICKUP.lng);
    const res = await call(pilot.token, 'POST', `/pilot/rides/${rideId}/arrived`, { lat: 10, lng: 10 });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.status).toBe('pilot_arrived');
  });

  it('a stale server location is PILOT_LOCATION_STALE, even if it was near', async () => {
    const rider = await newRider();
    const pilot = await newPilot();
    const { rideId } = await runRide(rider, pilot, 'accepted');
    const cur = locationStore.get(pilot.id)!;
    locationStore.upsert({ ...cur, updatedAt: Date.now() - 5 * 60_000 });
    const res = await call(pilot.token, 'POST', `/pilot/rides/${rideId}/arrived`, { lat: PICKUP.lat, lng: PICKUP.lng });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('PILOT_LOCATION_STALE');
    // The freshness window is admin config.
    await enableIntegrity({ arrivalLocationMaxAgeSec: 600 });
    expect((await call(pilot.token, 'POST', `/pilot/rides/${rideId}/arrived`)).statusCode).toBe(200);
  });
});

describe('complete() fake-trip sanity', () => {
  it('flags a zero-movement, instant trip: still completes, marks suspicious, files a flag, skips referral credit', async () => {
    await enableIntegrity();
    const rider = await newRider();
    const pilot = await newPilot();
    const referrer = await newRider();
    await ReferralRecord.create({
      userType: 'CUSTOMER', referrerUserId: new Types.ObjectId(referrer.id), referredUserId: new Types.ObjectId(rider.id),
      codeUsed: 'ABC123', requiredTrips: 1, rewardPaise: 3000,
    });
    const { rideId } = await runRide(rider, pilot);
    const done = await completeRide(pilot, rideId);
    expect(done.statusCode, done.body).toBe(200); // the rider's trip still completes
    const ride = (await Ride.findById(rideId))!;
    expect(ride.status).toBe('paid');
    expect(ride.suspiciousTrip).toBe(true);
    expect(ride.suspiciousReasons).toEqual(expect.arrayContaining(['too_short_duration', 'no_movement']));
    expect(await FraudFlag.countDocuments({ type: 'SUSPICIOUS_TRIP', rideId })).toBe(1);
    const rec = (await ReferralRecord.findOne({ referredUserId: rider.id }).lean())!;
    expect(rec).toMatchObject({ status: 'PENDING', completedTripsCount: 0 });
  });

  it('a real trip (time + movement) is not flagged', async () => {
    await enableIntegrity();
    const rider = await newRider();
    const pilot = await newPilot();
    const { rideId } = await runRide(rider, pilot);
    await Ride.updateOne({ _id: rideId }, { $set: { startedAt: new Date(Date.now() - 5 * 60_000) } });
    await moveTo(pilot.id, DROP.lat, DROP.lng);
    const done = await completeRide(pilot, rideId);
    expect(done.statusCode, done.body).toBe(200);
    const ride = (await Ride.findById(rideId))!;
    expect(ride.suspiciousTrip).toBeFalsy();
    expect(await FraudFlag.countDocuments({ type: 'SUSPICIOUS_TRIP', rideId })).toBe(0);
  });

  it('thresholds are config: 0 switches the checks off', async () => {
    await enableIntegrity({ minTripDurationSec: 0, minTripMovementM: 0 });
    const rider = await newRider();
    const pilot = await newPilot();
    const { rideId } = await runRide(rider, pilot);
    await completeRide(pilot, rideId);
    expect((await Ride.findById(rideId))!.suspiciousTrip).toBeFalsy();
  });

  it('settlement gives a suspicious trip no coupon subsidy (pilot is paid on what the rider paid)', async () => {
    const pilot = await newPilot({}, false);
    const rider = await newRider();
    const base = { riderId: rider.id, pilotId: pilot.id, fareTotalPaise: 9000, discountPaise: 1000, fare: { totalPaise: 9000, discountPaise: 1000, platformFeePaise: 0 } };
    const clean = await seedRideDoc(base);
    const fake = await seedRideDoc({ ...base, suspiciousTrip: true });
    await settleRideCompletion(String(clean._id));
    await settleRideCompletion(String(fake._id));
    expect(await LedgerEntry.countDocuments({ rideId: clean._id, type: 'coupon_subsidy' })).toBe(1);
    expect(await LedgerEntry.countDocuments({ rideId: fake._id, type: 'coupon_subsidy' })).toBe(0);
    const net = async (id: unknown) => (await LedgerEntry.findOne({ rideId: id as Types.ObjectId, type: 'pilot_net' }))!.amountPaise;
    expect(await net(clean._id)).toBe(8500); // 15% of the pre-discount 10000
    expect(await net(fake._id)).toBe(7650); // 15% of the 9000 the rider actually paid
  });
});
