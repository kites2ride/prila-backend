import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigSingleton } from '../src/modules/app/model.js';
import { Pilot } from '../src/modules/auth/model.js';
import { locationStore } from '../src/modules/dispatch/locationStore.js';
import { Ride } from '../src/modules/rides/model.js';
import { ACTIVE_PILOT_STATUSES } from '../src/modules/rides/stateMachine.js';
import { configCache } from '../src/lib/cache.js';
import { setupTestApp } from './helpers.js';
import { call, completeRide, newPilot, newRider, PICKUP, runRide, seedRideDoc } from './flow.js';

/** A pilot cannot go offline in the middle of a trip, so an app that lost track of the ride cannot end its tracking. */
setupTestApp();

afterEach(() => {
  vi.restoreAllMocks();
});

const goOffline = (pilot: { token: string }) =>
  call(pilot.token, 'POST', '/pilot/online', { online: false, lat: PICKUP.lat, lng: PICKUP.lng });

const setMaintenance = async (enabled: boolean) => {
  await ConfigSingleton.updateOne({ key: 'maintenance' }, { $set: { value: { enabled, message: 'Back soon.' } } });
  configCache.clear();
};

/** Online pilot holding a live ride, in the same state accept() leaves them in. */
async function pilotOnRide(status: string) {
  const pilot = await newPilot();
  const ride = await seedRideDoc({ status, pilotId: pilot.id, riderId: (await newRider()).id, paymentStatus: 'unpaid' });
  await Pilot.updateOne({ _id: pilot.id }, { $set: { idle: false } });
  locationStore.setStatus(pilot.id, 'on_ride', { offerRideId: String(ride._id) });
  return { pilot, rideId: String(ride._id) };
}

async function expectRefusedUnchanged(pilot: { id: string; token: string }) {
  const doc = await Pilot.findById(pilot.id).lean();
  const live = { ...locationStore.get(pilot.id)! };
  const res = await goOffline(pilot);
  expect(res.statusCode, res.body).toBe(409);
  expect(res.json()).toMatchObject({ ok: false, error: { code: 'ACTIVE_RIDE' } });
  expect(await Pilot.findById(pilot.id).lean()).toEqual(doc); // updatedAt included: nothing was written
  expect(locationStore.get(pilot.id)).toEqual(live);
  expect(doc).toMatchObject({ online: true, idle: false });
  expect(live).toMatchObject({ online: true, status: 'on_ride' });
}

async function expectGoesOffline(pilot: { id: string; token: string }) {
  const res = await goOffline(pilot);
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().data).toEqual({ online: false });
  expect(await Pilot.findById(pilot.id).lean()).toMatchObject({ online: false, idle: false });
  expect(locationStore.get(pilot.id)).toBeFalsy();
}

describe('POST /pilot/online { online: false } during a ride', () => {
  it.each(ACTIVE_PILOT_STATUSES)('409 ACTIVE_RIDE while the ride is %s, the pilot stays online and unchanged', async (status) => {
    const { pilot, rideId } = await pilotOnRide(status);
    await expectRefusedUnchanged(pilot);
    expect((await Ride.findById(rideId).lean())?.status).toBe(status);
  });

  it('an idle pilot goes offline normally, whatever rides others hold', async () => {
    await pilotOnRide('in_progress');
    await expectGoesOffline(await newPilot());
  });

  it('maintenance changes nothing: refused on a ride, allowed when idle', async () => {
    const { pilot } = await pilotOnRide('in_progress');
    const idle = await newPilot();
    await setMaintenance(true);
    await expectRefusedUnchanged(pilot);
    await expectGoesOffline(idle);
  });

  it('works again once the ride is completed', async () => {
    const pilot = await newPilot();
    const { rideId } = await runRide(await newRider(), pilot);
    await expectRefusedUnchanged(pilot);
    const done = await completeRide(pilot, rideId);
    expect(done.statusCode, done.body).toBe(200);
    await expectGoesOffline(pilot);
  });

  it('works again once the ride is cancelled, by the rider or by the pilot', async () => {
    const pilot = await newPilot();
    const rider = await newRider();
    const first = await runRide(rider, pilot, 'accepted');
    await expectRefusedUnchanged(pilot);
    const byRider = await call(rider.token, 'POST', `/rides/${first.rideId}/cancel`, { reasonCode: 'PLAN_CHANGED' });
    expect(byRider.statusCode, byRider.body).toBe(200);
    await expectGoesOffline(pilot);

    const pilot2 = await newPilot();
    const second = await runRide(await newRider(), pilot2, 'accepted');
    await expectRefusedUnchanged(pilot2);
    const byPilot = await call(pilot2.token, 'POST', `/pilot/rides/${second.rideId}/cancel`, { reasonCode: 'vehicle_problem' });
    expect(byPilot.statusCode, byPilot.body).toBe(200);
    await expectGoesOffline(pilot2);
  });

  it('a ride assigned between the check and the write is still caught: 409 and back online', async () => {
    const { pilot } = await pilotOnRide('pilot_arriving');
    const exists = vi.spyOn(Ride, 'exists').mockResolvedValueOnce(null as never); // the check ran just before the accept
    const res = await goOffline(pilot);
    expect(exists).toHaveBeenCalledTimes(2);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.code).toBe('ACTIVE_RIDE');
    expect(await Pilot.findById(pilot.id).lean()).toMatchObject({ online: true, idle: false });
    expect(locationStore.get(pilot.id)).toMatchObject({ online: true, status: 'on_ride' });
  });
});
