import { afterEach, describe, expect, it } from 'vitest';
import { City } from '../src/modules/app/model.js';
import { Pilot } from '../src/modules/auth/model.js';
import { env, validateEnvSafe } from '../src/config/env.js';
import { locationStore } from '../src/modules/dispatch/locationStore.js';
import { Ride } from '../src/modules/rides/model.js';
import {
  STALE_IN_PROGRESS_MS,
  STALE_PRE_PICKUP_MS,
  staleInProgressMs,
  stalePrePickupMs,
  sweepStaleRides,
} from '../src/modules/rides/sweeper.js';
import { app, setupTestApp } from './helpers.js';
import { newPilot, newRider, nextSeq, PICKUP, DROP } from './flow.js';

/**
 * Stale-ride cleanup thresholds: 25 min before pickup, 180 min during a trip (env-tunable). The clock is the
 * latest ride write (every status change bumps `updatedAt`) or pilot GPS ping, never the assignment time.
 */
setupTestApp();

const MIN = 60_000;
const ago = (min: number) => new Date(Date.now() - min * MIN);

type Status = 'pilot_assigned' | 'pilot_arriving' | 'pilot_arrived' | 'in_progress';

/** A pilot whose phone went quiet `silentMin` minutes ago (live entry kept, but old). */
async function silentPilot(silentMin: number) {
  const p = await newPilot();
  locationStore.upsert({ ...locationStore.get(p.id)!, updatedAt: Date.now() - silentMin * MIN });
  return p;
}

async function rideAt(status: Status, pilotId: string, lastUpdateMinAgo: number, extra: object = {}) {
  const rider = await newRider();
  const ride = await Ride.create({
    status, riderId: rider.id, pilotId, serviceType: 'bike', quoteId: `q-stale-${nextSeq()}`, distanceM: 1, durationSec: 1,
    cityId: (await City.findOne())!._id, startOtpHash: 'x',
    pickup: { location: { type: 'Point', coordinates: [PICKUP.lng, PICKUP.lat] } },
    drop: { location: { type: 'Point', coordinates: [DROP.lng, DROP.lat] } },
    ...extra,
  } as never);
  await Ride.collection.updateOne({ _id: ride._id }, { $set: { updatedAt: ago(lastUpdateMinAgo) } }); // bypass timestamps
  return String(ride._id);
}

const statusOf = async (id: string) => (await Ride.findById(id).lean())?.status;

describe('stale ride thresholds', () => {
  // Read at run time: the suite's env is loaded in setupTestApp's beforeAll, after this describe is collected.
  type Tunables = { STALE_PRE_PICKUP_MINUTES: number; STALE_IN_PROGRESS_MINUTES: number };
  const saved = { pre: 0, trip: 0 };
  afterEach(() => {
    const e = env() as Tunables;
    if (saved.pre) e.STALE_PRE_PICKUP_MINUTES = saved.pre;
    if (saved.trip) e.STALE_IN_PROGRESS_MINUTES = saved.trip;
    saved.pre = 0;
    saved.trip = 0;
  });

  it('defaults to 25 min before pickup and 180 min in a trip', () => {
    expect(STALE_PRE_PICKUP_MS).toBe(25 * MIN);
    expect(STALE_IN_PROGRESS_MS).toBe(180 * MIN);
    if (process.env.STALE_PRE_PICKUP_MINUTES === undefined) expect(stalePrePickupMs()).toBe(25 * MIN);
    if (process.env.STALE_IN_PROGRESS_MINUTES === undefined) expect(staleInProgressMs()).toBe(180 * MIN);
  });

  it('pre-pickup: 24 min of silence is kept, 26 min is cancelled (no fee, pilot freed, system entry)', async () => {
    const keepPilot = await silentPilot(60);
    const dropPilot = await silentPilot(60);
    const kept = await rideAt('pilot_arriving', keepPilot.id, 24);
    const dropped = await rideAt('pilot_arriving', dropPilot.id, 26);

    const out = await sweepStaleRides(app);
    expect(out.staleActive).toBe(1);
    expect(await statusOf(kept)).toBe('pilot_arriving');

    const r = await Ride.findById(dropped).lean();
    expect(r?.status).toBe('cancelled_by_system');
    expect(r?.cancelReasonCode).toBe('stale_pre_pickup');
    expect(r?.cancellationFeePaise ?? 0).toBe(0);
    expect(r?.timeline?.at(-1)).toMatchObject({ from: 'pilot_arriving', to: 'cancelled_by_system', actor: 'system' });
    // The pilot is free again, in the DB and in the live dispatch store.
    expect((await Pilot.findById(dropPilot.id).lean())?.idle).toBe(true);
    expect(locationStore.get(dropPilot.id)?.status).toBe('idle');
  });

  it('in progress: 179 min of silence is kept, 181 min is cancelled', async () => {
    const keepPilot = await silentPilot(300);
    const dropPilot = await silentPilot(300);
    const kept = await rideAt('in_progress', keepPilot.id, 179);
    const dropped = await rideAt('in_progress', dropPilot.id, 181);

    expect((await sweepStaleRides(app)).staleActive).toBe(1);
    expect(await statusOf(kept)).toBe('in_progress');
    const r = await Ride.findById(dropped).lean();
    expect(r?.status).toBe('cancelled_by_system');
    expect(r?.cancelReasonCode).toBe('stale_in_progress');
    expect(r?.cancellationFeePaise ?? 0).toBe(0);
    expect((await Pilot.findById(dropPilot.id).lean())?.idle).toBe(true);
  });

  it('the clock restarts at the latest transition: assigned 18 min ago, arrived 7 min ago is kept', async () => {
    const pilot = await silentPilot(7);
    const id = await rideAt('pilot_arrived', pilot.id, 7, {
      arrivedAt: ago(7),
      timeline: [
        { at: ago(18), from: 'searching', to: 'pilot_assigned', actor: 'pilot' },
        { at: ago(7), from: 'pilot_assigned', to: 'pilot_arrived', actor: 'pilot' },
      ],
    });
    // Even 20 more minutes of waiting at pickup (27 min after assignment) stays inside the window.
    expect((await sweepStaleRides(app, new Date(Date.now() + 17 * MIN))).staleActive).toBe(0);
    expect(await statusOf(id)).toBe('pilot_arrived');
  });

  it('a real status change bumps the clock (marking arrived through the API)', async () => {
    const pilot = await newPilot();
    const id = await rideAt('pilot_arriving', pilot.id, 24);
    const arr = await app.inject({
      method: 'POST', url: `/api/v1/pilot/rides/${id}/arrived`, headers: { authorization: `Bearer ${pilot.token}` },
    });
    expect(arr.statusCode, arr.body).toBe(200);
    locationStore.upsert({ ...locationStore.get(pilot.id)!, updatedAt: Date.now() - 60 * MIN }); // phone goes quiet now
    const r = await Ride.findById(id).lean();
    expect(Date.now() - new Date(r!.updatedAt as unknown as Date).getTime()).toBeLessThan(MIN);
    expect((await sweepStaleRides(app)).staleActive).toBe(0);
    expect(await statusOf(id)).toBe('pilot_arrived');
  });

  it('env override is read at sweep time', async () => {
    const e = env() as Tunables;
    saved.pre = e.STALE_PRE_PICKUP_MINUTES;
    e.STALE_PRE_PICKUP_MINUTES = 40;
    const pilot = await silentPilot(120);
    const id = await rideAt('pilot_assigned', pilot.id, 30);
    expect(stalePrePickupMs()).toBe(40 * MIN);
    expect((await sweepStaleRides(app)).staleActive).toBe(0); // 30 < 40
    expect(await statusOf(id)).toBe('pilot_assigned');

    saved.trip = e.STALE_IN_PROGRESS_MINUTES;
    e.STALE_IN_PROGRESS_MINUTES = 90;
    const tripPilot = await silentPilot(300);
    const trip = await rideAt('in_progress', tripPilot.id, 100);
    expect((await sweepStaleRides(app)).staleActive).toBe(1); // 100 > 90
    expect(await statusOf(trip)).toBe('cancelled_by_system');
  });

  it('env schema rejects values below the minimums (and above the max)', () => {
    const base = {
      NODE_ENV: 'test',
      MONGODB_URI: 'mongodb://localhost/x',
      JWT_SECRET: 'test-jwt-secret-key-32chars!!',
      ADMIN_LOGINS: JSON.stringify({ 'ops@prila.local': 'adminpass' }),
    };
    expect(validateEnvSafe(base)).toEqual([]);
    expect(validateEnvSafe({ ...base, STALE_PRE_PICKUP_MINUTES: '10', STALE_IN_PROGRESS_MINUTES: '60' })).toEqual([]);
    expect(validateEnvSafe({ ...base, STALE_PRE_PICKUP_MINUTES: '9' }).join()).toContain('STALE_PRE_PICKUP_MINUTES');
    expect(validateEnvSafe({ ...base, STALE_IN_PROGRESS_MINUTES: '59' }).join()).toContain('STALE_IN_PROGRESS_MINUTES');
    expect(validateEnvSafe({ ...base, STALE_IN_PROGRESS_MINUTES: '1441' }).join()).toContain('STALE_IN_PROGRESS_MINUTES');
  });
});
