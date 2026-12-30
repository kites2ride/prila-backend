import { afterEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import { City } from '../src/modules/app/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { locationStore } from '../src/modules/dispatch/locationStore.js';
import { Ride } from '../src/modules/rides/model.js';
import { _resetActiveTripCaches } from '../src/modules/rides/activeTrip.js';
import { ACTIVE_PILOT_STATUSES } from '../src/modules/rides/stateMachine.js';
import { sweepStaleRides } from '../src/modules/rides/sweeper.js';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';

/**
 * Accept vs cancel races. Every pair of writers is guarded by an atomic conditional update on the ride's
 * current status (and pilot), so when they run at the same time exactly one wins, the other gets a clean
 * 409, and nothing is left half-done: no pilot stuck "on ride" for a cancelled ride, no fee computed from
 * a state the ride is no longer in, no "Captain assigned" for a ride the rider already cancelled.
 */
setupTestApp();

let seq = 0;
const PICKUP = { lat: 17.9689, lng: 79.5941 };
const DROP = { lat: 17.97, lng: 79.6 };
const FEE = 2000;
const ITERATIONS = 12;

function call(token: string, url: string, payload: object) {
  return app.inject({ method: 'POST', url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload });
}

async function onlinePilot() {
  const city = await City.findOne();
  const p = await Pilot.create({
    phone: `96${String(10_000_000 + seq++).slice(1)}`, status: 'active', name: `Pilot ${seq}`, vehicleType: 'bike',
    vehicleNumber: `TS09RC${1000 + seq}`, kycStatus: 'approved', cityId: city!._id,
  });
  const token = app.jwt.sign({ sub: String(p._id), typ: 'pilot' });
  const res = await call(token, '/pilot/online', { online: true, lat: PICKUP.lat, lng: PICKUP.lng });
  expect(res.statusCode).toBe(200);
  return { id: String(p._id), token };
}

async function newRider() {
  const r = await Rider.create({ ...DONE_PROFILE, phone: `97${String(10_000_000 + seq++).slice(1)}` });
  return { id: String(r._id), token: app.jwt.sign({ sub: String(r._id), typ: 'access' }) };
}

/** Fresh state for one round: no rides, every pilot idle (DB + live store), caches cleared. */
async function resetRound(pilotIds: string[]) {
  await Ride.deleteMany({});
  _resetActiveTripCaches();
  for (const id of pilotIds) {
    await Pilot.updateOne({ _id: id }, { $set: { idle: true, online: true } });
    locationStore.setStatus(id, 'idle');
  }
}

/** A searching ride whose open offer is held by `pilotIds` (as the batch dispatcher would leave it). */
async function offeredRide(riderId: string, pilotIds: string[], extra: Record<string, unknown> = {}) {
  const city = await City.findOne();
  const ids = pilotIds.map((id) => new Types.ObjectId(id));
  const ride = await Ride.create({
    status: 'searching', riderId, serviceType: 'bike', quoteId: `q-race-${seq++}`, distanceM: 1000, durationSec: 300,
    cityId: city!._id, startOtpHash: 'x', fareTotalPaise: 5000, fare: { totalPaise: 5000, cancellationFeePaise: FEE },
    pickup: { location: { type: 'Point', coordinates: [PICKUP.lng, PICKUP.lat] } },
    drop: { location: { type: 'Point', coordinates: [DROP.lng, DROP.lat] } },
    currentBatchPilotIds: ids, offeredPilotIds: ids,
    acceptDeadlineAt: new Date(Date.now() + 30_000), searchStartedAt: new Date(), searchExpiresAt: new Date(Date.now() + 60_000),
    ...extra,
  } as never);
  for (const id of pilotIds) expect(locationStore.claimOffer(id, String(ride._id), Date.now() + 30_000)).toBe(true);
  return String(ride._id);
}

/** A ride this pilot accepted long ago (outside the free-cancel grace window), now on the way to pickup. */
async function assignedRide(riderId: string, pilotId: string) {
  const city = await City.findOne();
  const at = new Date(Date.now() - 10 * 60_000);
  const ride = await Ride.create({
    status: 'pilot_arriving', riderId, pilotId, serviceType: 'bike', quoteId: `q-race-${seq++}`, distanceM: 1000,
    durationSec: 300, cityId: city!._id, startOtpHash: 'x', fareTotalPaise: 5000,
    fare: { totalPaise: 5000, cancellationFeePaise: FEE },
    pickup: { location: { type: 'Point', coordinates: [PICKUP.lng, PICKUP.lat] } },
    drop: { location: { type: 'Point', coordinates: [DROP.lng, DROP.lat] } },
    timeline: [
      { at, from: 'searching', to: 'pilot_assigned', actor: 'pilot', actorId: pilotId },
      { at, from: 'pilot_assigned', to: 'pilot_arriving', actor: 'system' },
    ],
  } as never);
  await Pilot.updateOne({ _id: pilotId }, { $set: { idle: false } });
  locationStore.setStatus(pilotId, 'on_ride', { offerRideId: String(ride._id) });
  return String(ride._id);
}

const accept = (pilot: { token: string }, rideId: string) =>
  call(pilot.token, `/pilot/rides/${rideId}/accept`, { idempotencyKey: `acc-race-${seq++}` });
const riderCancel = (rider: { token: string }, rideId: string, reasonCode = 'PLAN_CHANGED') =>
  call(rider.token, `/rides/${rideId}/cancel`, { reasonCode });
const pilotCancel = (pilot: { token: string }, rideId: string) =>
  call(pilot.token, `/pilot/rides/${rideId}/cancel`, { reasonCode: 'vehicle_problem' });

/** Start both calls together (second-first on odd rounds) and return the results as [first, second]. */
async function race<A, B>(flip: boolean, a: () => Promise<A>, b: () => Promise<B>): Promise<[A, B]> {
  if (!flip) return Promise.all([a(), b()]);
  const [rb, ra] = await Promise.all([b(), a()]);
  return [ra, rb];
}

const LIVE = ACTIVE_PILOT_STATUSES;
const code = (res: { json: () => { error?: { code?: string } } }) => res.json().error?.code;

/** The pilot's DB flag and live dispatch state agree with whether they hold a live ride. */
async function expectPilotConsistent(pilotId: string) {
  const live = await Ride.findOne({ pilotId, status: { $in: LIVE } }).lean();
  const doc = await Pilot.findById(pilotId).lean();
  const state = locationStore.get(pilotId);
  if (live) {
    expect(doc!.idle).toBe(false);
    expect(state?.status).toBe('on_ride');
  } else {
    expect(doc!.idle).toBe(true);
    expect(state?.status).toBe('idle');
  }
}

/** Status changes in the timeline form one valid chain ending at the ride's status; nothing after a terminal state. */
function expectTimelineChain(ride: { status?: string | null; timeline?: Array<{ from?: string | null; to?: string | null }> }) {
  const tl = ride.timeline ?? [];
  for (let i = 1; i < tl.length; i++) expect(tl[i]!.from).toBe(tl[i - 1]!.to);
  if (tl.length) expect(tl[tl.length - 1]!.to).toBe(ride.status);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pilot accept vs rider cancel (searching ride)', () => {
  it('in parallel, both orderings, many rounds: one consistent outcome, the loser gets a clean 409', async () => {
    const pilot = await onlinePilot();
    const rider = await newRider();
    const seen = new Set<string>();
    for (let i = 0; i < ITERATIONS * 2; i++) {
      await resetRound([pilot.id]);
      const rideId = await offeredRide(rider.id, [pilot.id]);
      const [acc, can] = await race(i % 2 === 1, () => accept(pilot, rideId), () => riderCancel(rider, rideId));
      const ride = (await Ride.findById(rideId).lean())!;

      // At least one side won; a loser is always a clean 409 with a known code (never a 500).
      expect(acc.statusCode === 200 || can.statusCode === 200, `${acc.body} | ${can.body}`).toBe(true);
      if (acc.statusCode !== 200) {
        expect(acc.statusCode, acc.body).toBe(409);
        expect(['RIDE_STATE_INVALID', 'RIDE_TAKEN']).toContain(code(acc));
      }
      if (can.statusCode !== 200) {
        expect(can.statusCode, can.body).toBe(409);
        expect(code(can)).toBe('RIDE_STATE_INVALID');
      }

      if (can.statusCode === 200) {
        // Cancel took effect (before the accept, or right after it, inside the free grace window).
        expect(ride.status).toBe('cancelled_by_rider');
        expect(ride.cancellationFeePaise ?? 0).toBe(0);
        expect(ride.platformRevenuePaise ?? 0).toBe(0);
        if (acc.statusCode === 200) {
          // Both succeeded only as a serial history: accept first, then cancel.
          expect(String(ride.pilotId)).toBe(pilot.id);
          seen.add('accept-then-cancel');
        } else {
          seen.add(ride.pilotId ? 'accept-undone-by-cancel' : 'cancel-first');
        }
      } else {
        // Accept won; the cancel computed from the old 'searching' snapshot was refused, not applied.
        expect(acc.statusCode).toBe(200);
        expect(ride.status).toBe('pilot_arriving');
        expect(String(ride.pilotId)).toBe(pilot.id);
        expect(ride.cancellationFeePaise ?? 0).toBe(0);
        seen.add('accept-first');
      }
      expect(ride.currentBatchPilotIds ?? []).toHaveLength(0);
      expect(ride.timeline.filter((t) => t.to === 'pilot_assigned').length).toBeLessThanOrEqual(1);
      expectTimelineChain(ride);
      await expectPilotConsistent(pilot.id);
    }
    expect(seen.size).toBeGreaterThan(0);
  });

  it('rider cancel landing between the accept write and its side effects leaves the pilot free, not stuck on the ride', async () => {
    const pilot = await onlinePilot();
    const rider = await newRider();
    await resetRound([pilot.id]);
    const rideId = await offeredRide(rider.id, [pilot.id]);

    // Pause accept right after its atomic claim (its first pilot write) and let the rider cancel go through there.
    const orig = Pilot.updateOne.bind(Pilot) as (...a: unknown[]) => unknown;
    let cancelRes: Awaited<ReturnType<typeof riderCancel>> | undefined;
    vi.spyOn(Pilot, 'updateOne').mockImplementation(((...args: unknown[]) => {
      const update = args[1] as { $set?: { idle?: boolean } } | undefined;
      if (!cancelRes && update?.$set?.idle === false) {
        return (async () => {
          cancelRes = await riderCancel(rider, rideId);
          return orig(...args);
        })();
      }
      return orig(...args);
    }) as never);

    const acc = await accept(pilot, rideId);
    vi.restoreAllMocks();

    expect(cancelRes!.statusCode, cancelRes!.body).toBe(200);
    expect(acc.statusCode, acc.body).toBe(409);
    expect(code(acc)).toBe('RIDE_STATE_INVALID');
    const ride = (await Ride.findById(rideId).lean())!;
    expect(ride.status).toBe('cancelled_by_rider');
    expect(ride.cancellationFeePaise ?? 0).toBe(0); // cancelled seconds after assignment: inside the grace window
    expect(ride.timeline.some((t) => t.to === 'pilot_arriving' && ride.timeline.indexOf(t) > ride.timeline.findIndex((x) => x.to === 'cancelled_by_rider'))).toBe(false);
    expectTimelineChain(ride);
    await expectPilotConsistent(pilot.id); // idle in DB and in the live store
  });

  it('a cancel computed while searching is refused if a pilot accepted before it was written', async () => {
    const pilot = await onlinePilot();
    const rider = await newRider();
    await resetRound([pilot.id]);
    const rideId = await offeredRide(rider.id, [pilot.id]);

    // The rider's cancel reads the ride (searching, free); the pilot's accept completes before the cancel writes.
    const orig = Ride.findOne.bind(Ride) as (...a: unknown[]) => unknown;
    let accRes: Awaited<ReturnType<typeof accept>> | undefined;
    vi.spyOn(Ride, 'findOne').mockImplementation(((...args: unknown[]) => {
      const filter = args[0] as { riderId?: unknown } | undefined;
      if (!accRes && filter?.riderId) {
        return (async () => {
          const doc = await (orig(...args) as Promise<unknown>);
          accRes = await accept(pilot, rideId);
          return doc;
        })();
      }
      return orig(...args);
    }) as never);

    const can = await riderCancel(rider, rideId);
    vi.restoreAllMocks();

    expect(accRes!.statusCode, accRes!.body).toBe(200);
    expect(can.statusCode, can.body).toBe(409);
    expect(code(can)).toBe('RIDE_STATE_INVALID');
    const ride = (await Ride.findById(rideId).lean())!;
    expect(ride.status).toBe('pilot_arriving');
    expect(String(ride.pilotId)).toBe(pilot.id);
    await expectPilotConsistent(pilot.id);

    // The rider retries on the fresh state: still free (grace window), and the pilot is released.
    const again = await riderCancel(rider, rideId);
    expect(again.statusCode, again.body).toBe(200);
    const done = (await Ride.findById(rideId).lean())!;
    expect(done.status).toBe('cancelled_by_rider');
    expect(done.cancellationFeePaise ?? 0).toBe(0);
    await expectPilotConsistent(pilot.id);
  });
});

describe('rider cancel fee is never computed from a stale state', () => {
  it('fee read while the pilot was assigned is not charged after the pilot cancelled back to searching', async () => {
    const pilot = await onlinePilot();
    const rider = await newRider();
    await resetRound([pilot.id]);
    const rideId = await assignedRide(rider.id, pilot.id);

    const orig = Ride.findOne.bind(Ride) as (...a: unknown[]) => unknown;
    let pcRes: Awaited<ReturnType<typeof pilotCancel>> | undefined;
    vi.spyOn(Ride, 'findOne').mockImplementation(((...args: unknown[]) => {
      const filter = args[0] as { riderId?: unknown } | undefined;
      if (!pcRes && filter?.riderId) {
        return (async () => {
          const doc = await (orig(...args) as Promise<unknown>); // rider sees pilot_arriving, 10 min after accept: fee due
          pcRes = await pilotCancel(pilot, rideId); // ...but the pilot cancels first: the ride is searching again
          return doc;
        })();
      }
      return orig(...args);
    }) as never);

    const can = await riderCancel(rider, rideId);
    vi.restoreAllMocks();

    expect(pcRes!.statusCode, pcRes!.body).toBe(200);
    expect(can.statusCode, can.body).toBe(409);
    expect(code(can)).toBe('RIDE_STATE_INVALID');
    const ride = (await Ride.findById(rideId).lean())!;
    expect(ride.status).toBe('searching');
    expect(ride.pilotId ?? null).toBeNull();
    expect(ride.cancellationFeePaise ?? 0).toBe(0);
    await expectPilotConsistent(pilot.id);

    // Retrying on the fresh state cancels for free (no pilot any more).
    const again = await riderCancel(rider, rideId);
    expect(again.statusCode, again.body).toBe(200);
    const done = (await Ride.findById(rideId).lean())!;
    expect(done.status).toBe('cancelled_by_rider');
    expect(done.cancellationFeePaise ?? 0).toBe(0);
  });

  it('rider cancel vs pilot cancel in parallel: fee only when the ride still had its pilot', async () => {
    const pilot = await onlinePilot();
    const rider = await newRider();
    for (let i = 0; i < ITERATIONS; i++) {
      await resetRound([pilot.id]);
      const rideId = await assignedRide(rider.id, pilot.id);
      const [can, pc] = await race(i % 2 === 1, () => riderCancel(rider, rideId), () => pilotCancel(pilot, rideId));
      const ride = (await Ride.findById(rideId).lean())!;
      expect(can.statusCode === 200 || pc.statusCode === 200, `${can.body} | ${pc.body}`).toBe(true);
      for (const r of [can, pc]) if (r.statusCode !== 200) expect(r.statusCode, r.body).toBe(409);
      if (ride.status === 'cancelled_by_rider' && ride.pilotId) {
        // Rider won against the assigned pilot, 10 min after accept: fee charged once.
        expect(ride.cancellationFeePaise).toBe(FEE);
        expect(ride.platformRevenuePaise).toBe(FEE);
      } else {
        // Pilot cancelled first (back to searching, maybe then cancelled by the rider): never a fee.
        expect(ride.pilotId ?? null).toBeNull();
        expect(ride.cancellationFeePaise ?? 0).toBe(0);
      }
      expectTimelineChain(ride);
      await expectPilotConsistent(pilot.id);
    }
  });
});

describe('two pilots accept the same ride at once', () => {
  it('exactly one gets it, the other gets RIDE_TAKEN and is released', async () => {
    const a = await onlinePilot();
    const b = await onlinePilot();
    const rider = await newRider();
    const wins = { a: 0, b: 0 };
    for (let i = 0; i < ITERATIONS; i++) {
      await resetRound([a.id, b.id]);
      const rideId = await offeredRide(rider.id, [a.id, b.id]);
      const [ra, rb] = await race(i % 2 === 1, () => accept(a, rideId), () => accept(b, rideId));
      const ok = [ra, rb].filter((r) => r.statusCode === 200);
      expect(ok, `${ra.body} | ${rb.body}`).toHaveLength(1);
      const loser = ra.statusCode === 200 ? rb : ra;
      expect(loser.statusCode).toBe(409);
      expect(code(loser)).toBe('RIDE_TAKEN');
      const winner = ra.statusCode === 200 ? a : b;
      const other = winner === a ? b : a;
      wins[winner === a ? 'a' : 'b'] += 1;

      const ride = (await Ride.findById(rideId).lean())!;
      expect(ride.status).toBe('pilot_arriving');
      expect(String(ride.pilotId)).toBe(winner.id);
      expect(ride.timeline.filter((t) => t.to === 'pilot_assigned')).toHaveLength(1);
      expectTimelineChain(ride);
      await expectPilotConsistent(winner.id);
      await expectPilotConsistent(other.id);
    }
    expect(wins.a + wins.b).toBe(ITERATIONS);
  });
});

describe('pilot accept vs the no-pilot sweeper', () => {
  it('in parallel: either the pilot gets the ride or it ends as no_pilot_found, never both', async () => {
    const pilot = await onlinePilot();
    const rider = await newRider();
    for (let i = 0; i < ITERATIONS; i++) {
      await resetRound([pilot.id]);
      // Search window already over (the sweeper may end it) while the pilot's offer is still open.
      const rideId = await offeredRide(rider.id, [pilot.id], { searchExpiresAt: new Date(Date.now() - 60_000) });
      const [acc, swept] = await race(i % 2 === 1, () => accept(pilot, rideId), () => sweepStaleRides(app));
      const ride = (await Ride.findById(rideId).lean())!;
      if (acc.statusCode === 200) {
        expect(swept.noPilot).toBe(0);
        expect(ride.status).toBe('pilot_arriving');
        expect(String(ride.pilotId)).toBe(pilot.id);
      } else {
        expect(acc.statusCode, acc.body).toBe(409);
        expect(code(acc)).toBe('RIDE_STATE_INVALID');
        expect(swept.noPilot).toBe(1);
        expect(ride.status).toBe('no_pilot_found');
        expect(ride.pilotId ?? null).toBeNull();
      }
      expectTimelineChain(ride);
      await expectPilotConsistent(pilot.id);
    }
  });
});
