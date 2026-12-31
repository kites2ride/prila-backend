import { afterEach, describe, expect, it, vi } from 'vitest';
import { Pilot } from '../src/modules/auth/model.js';
import { getDispatchConfig } from '../src/modules/dispatch/config.js';
import { locationStore } from '../src/modules/dispatch/locationStore.js';
import { Ride } from '../src/modules/rides/model.js';
import { ACTIVE_PILOT_STATUSES } from '../src/modules/rides/stateMachine.js';
import { setupTestApp } from './helpers.js';
import { call, estimateAndBook, newPilot, newRider, nextSeq, PICKUP, setFare } from './flow.js';

/**
 * A pilot who goes offline gives up the ride offer they hold, and nobody can accept while offline. The offer lives on
 * the ride, so going offline and accepting at the same moment end with exactly one winner: never a pilot who is on a
 * trip and marked offline.
 */
setupTestApp();

afterEach(() => {
  vi.restoreAllMocks();
});

type P = { id: string; token: string };
const ROUNDS = 15;

const toggle = (p: P, online: boolean) => call(p.token, 'POST', '/pilot/online', { online, lat: PICKUP.lat, lng: PICKUP.lng });
const accept = (p: P, rideId: string) => call(p.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: `acc-${nextSeq()}-offline` });
const offers = async (p: P) => (await call(p.token, 'GET', '/pilot/rides/offers')).json().data.items.map((r: { id: string }) => r.id) as string[];
const inBatch = async (rideId: string) => ((await Ride.findById(rideId).lean())!.currentBatchPilotIds ?? []).map(String);

/** A ride booked for real, so the dispatcher itself opened the offer and set its timers. */
async function bookRide() {
  await setFare();
  const book = await estimateAndBook(await newRider());
  expect(book.statusCode, book.body).toBe(200);
  return book.json().data.id as string;
}

async function offeredTo(...pilots: P[]) {
  const rideId = await bookRide();
  expect((await inBatch(rideId)).sort()).toEqual(pilots.map((p) => p.id).sort());
  return rideId;
}

/** Far below the offer timeout, so passing means the ride did not wait for it. */
async function soon(check: () => Promise<void>) {
  expect((await getDispatchConfig()).offerTimeoutSec).toBeGreaterThanOrEqual(10);
  await vi.waitFor(check, { timeout: 3_000, interval: 25 });
}

/** Holds back accept's write to the ride (after all its checks) until `before` has run. */
function beforeAcceptWrite(before: () => Promise<unknown>) {
  const original = Ride.findOneAndUpdate.bind(Ride) as (...a: unknown[]) => Promise<unknown>;
  let used = false;
  vi.spyOn(Ride, 'findOneAndUpdate').mockImplementation(((...args: unknown[]) => {
    const update = args[1] as { $set?: { status?: string } } | undefined;
    if (used || update?.$set?.status !== 'pilot_arriving') return original(...args);
    used = true;
    return before().then(() => original(...args));
  }) as never);
}

async function expectOnTrip(p: P, rideId: string) {
  const ride = (await Ride.findById(rideId).lean())!;
  expect(ACTIVE_PILOT_STATUSES).toContain(ride.status);
  expect(String(ride.pilotId)).toBe(p.id);
  expect(await Pilot.findById(p.id).lean()).toMatchObject({ online: true, idle: false });
  expect(locationStore.get(p.id)).toMatchObject({ online: true, status: 'on_ride', offerRideId: rideId });
}

async function expectOfflineWithoutRide(p: P, rideId: string) {
  const ride = (await Ride.findById(rideId).lean())!;
  expect(ride.status).toBe('searching');
  expect(ride.pilotId ?? null).toBeNull();
  expect((ride.currentBatchPilotIds ?? []).map(String)).not.toContain(p.id);
  expect(await Pilot.findById(p.id).lean()).toMatchObject({ online: false, idle: false });
  expect(locationStore.get(p.id)).toBeFalsy();
}

describe('going offline with an open offer', () => {
  it('offer open, pilot goes offline, accept is 409 PILOT_OFFLINE and nothing changes', async () => {
    const pilot = await newPilot();
    const rideId = await offeredTo(pilot);
    expect(await offers(pilot)).toEqual([rideId]);

    expect((await toggle(pilot, false)).statusCode).toBe(200);
    expect(await offers(pilot)).toEqual([]);
    const res = await accept(pilot, rideId);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ ok: false, error: { code: 'PILOT_OFFLINE' } });
    await expectOfflineWithoutRide(pilot, rideId);
  });

  it('the ride goes to the next pilot at once, not at the offer timeout', async () => {
    const first = await newPilot();
    const rideId = await offeredTo(first);
    const next = await newPilot(); // came online after the offer went out
    expect(await inBatch(rideId)).toEqual([first.id]);

    await toggle(first, false);
    await soon(async () => expect(await offers(next)).toEqual([rideId]));
    const res = await accept(next, rideId);
    expect(res.statusCode, res.body).toBe(200);
    await expectOnTrip(next, rideId);
  });

  it('other pilots holding the same offer keep it, and no second batch goes out', async () => {
    const a = await newPilot();
    const b = await newPilot();
    const rideId = await offeredTo(a, b);
    const before = (await Ride.findById(rideId).lean())!;

    await toggle(a, false);
    const after = (await Ride.findById(rideId).lean())!;
    expect(after.currentBatchPilotIds!.map(String)).toEqual([b.id]);
    expect(after.acceptDeadlineAt).toEqual(before.acceptDeadlineAt);
    expect(after.dispatchGen).toBe(before.dispatchGen);
    expect((await accept(b, rideId)).statusCode).toBe(200);
    await expectOnTrip(b, rideId);
  });

  it('the last two pilots leaving together start exactly one new batch', async () => {
    const a = await newPilot();
    const b = await newPilot();
    const rideId = await offeredTo(a, b);
    const next = await newPilot();
    const gen = (await Ride.findById(rideId).lean())!.dispatchGen!;

    await Promise.all([toggle(a, false), toggle(b, false)]);
    await soon(async () => expect(await inBatch(rideId)).toEqual([next.id]));
    // One step to close the empty batch, one for the new search.
    expect((await Ride.findById(rideId).lean())!.dispatchGen).toBe(gen + 2);
  });

  it('back online, the pilot is free for new rides', async () => {
    const pilot = await newPilot();
    await offeredTo(pilot);
    await toggle(pilot, false);
    expect((await toggle(pilot, true)).statusCode).toBe(200);
    expect(locationStore.get(pilot.id)).toMatchObject({ online: true, status: 'idle' });
    const second = await bookRide();
    expect(await inBatch(second)).toEqual([pilot.id]);
    expect((await accept(pilot, second)).statusCode).toBe(200);
    await expectOnTrip(pilot, second);
  });

  it('going offline while the offer is being written: no ghost offer, and the ride moves on', async () => {
    const pilot = await newPilot();
    const original = Ride.findOneAndUpdate.bind(Ride) as (...a: unknown[]) => Promise<unknown>;
    let next: P | undefined;
    vi.spyOn(Ride, 'findOneAndUpdate').mockImplementation(((...args: unknown[]) => {
      const update = args[1] as { $addToSet?: { offeredPilotIds?: unknown } } | undefined;
      if (next || !update?.$addToSet?.offeredPilotIds) return original(...args);
      return (async () => {
        next = await newPilot();
        expect((await toggle(pilot, false)).statusCode).toBe(200); // the pilot was picked, the offer is not saved yet
        return original(...args);
      })();
    }) as never);

    const rideId = await bookRide();
    await soon(async () => expect(await inBatch(rideId)).toEqual([next!.id]));
    expect((await accept(pilot, rideId)).json().error.code).toBe('PILOT_OFFLINE');
    expect((await accept(next!, rideId)).statusCode).toBe(200);
  });
});

describe('going offline and accepting at the same moment', () => {
  it('offline finishes between the checks of accept and its write: accept is 409, the ride is offered on', async () => {
    const pilot = await newPilot();
    const rideId = await offeredTo(pilot);
    const next = await newPilot();
    let off: Awaited<ReturnType<typeof toggle>> | undefined;
    beforeAcceptWrite(async () => {
      off = await toggle(pilot, false);
    });

    const res = await accept(pilot, rideId);
    expect(off!.statusCode, off!.body).toBe(200);
    expect(res.statusCode, res.body).toBe(409);
    await expectOfflineWithoutRide(pilot, rideId);
    await soon(async () => expect(await offers(next)).toEqual([rideId]));
  });

  it('accept wins after the pilot was already written offline: offline is 409 ACTIVE_RIDE, the pilot is online', async () => {
    const pilot = await newPilot();
    const rideId = await offeredTo(pilot);

    // accept passes its checks, then waits until going offline has saved online:false and starts withdrawing.
    let letAcceptWrite!: () => void;
    const mayWrite = new Promise<void>((r) => (letAcceptWrite = r));
    let atWrite!: () => void;
    const reachedWrite = new Promise<void>((r) => (atWrite = r));
    beforeAcceptWrite(() => {
      atWrite();
      return mayWrite;
    });
    const accepting = accept(pilot, rideId).then((r) => r);
    await reachedWrite;

    const originalFind = Ride.find.bind(Ride) as (...a: unknown[]) => unknown;
    let onlineInDb: unknown;
    vi.spyOn(Ride, 'find').mockImplementationOnce(((...args: unknown[]) => ({
      select: () => ({
        lean: async () => {
          onlineInDb = (await Pilot.findById(pilot.id).lean())!.online;
          letAcceptWrite();
          await accepting;
          return (originalFind(...args) as { select: (f: string) => { lean: () => Promise<unknown> } }).select('_id').lean();
        },
      }),
    })) as never);

    const off = await toggle(pilot, false);
    expect(onlineInDb).toBe(false); // the dangerous window was really open
    expect((await accepting).statusCode).toBe(200);
    expect(off.statusCode, off.body).toBe(409);
    expect(off.json().error.code).toBe('ACTIVE_RIDE');
    await expectOnTrip(pilot, rideId);
  });

  it('a suspended pilot is never put back online by a late accept', async () => {
    const pilot = await newPilot();
    const rideId = await offeredTo(pilot);
    beforeAcceptWrite(() => Pilot.updateOne({ _id: pilot.id }, { $set: { online: false, status: 'suspended' } }).exec());
    await accept(pilot, rideId);
    expect((await Pilot.findById(pilot.id).lean())!.online).toBe(false);
  });

  it(`${ROUNDS} real races: one winner each time, never on a trip while offline`, async () => {
    const seen = { accepted: 0, offline: 0 };
    for (let i = 0; i < ROUNDS; i++) {
      const pilot = await newPilot();
      const rideId = await offeredTo(pilot);
      // Vary who starts first so both outcomes get a chance.
      const wait = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
      const lead = i - Math.floor(ROUNDS / 2);
      const [acc, off] = await Promise.all([
        wait(-lead).then(() => accept(pilot, rideId)),
        wait(lead).then(() => toggle(pilot, false)),
      ]);
      expect([acc.statusCode, off.statusCode].sort(), `${acc.body} / ${off.body}`).toEqual([200, 409]);
      if (acc.statusCode === 200) {
        seen.accepted++;
        expect(off.json().error.code).toBe('ACTIVE_RIDE');
        await expectOnTrip(pilot, rideId);
      } else {
        seen.offline++;
        await expectOfflineWithoutRide(pilot, rideId);
      }
      await Ride.updateOne({ _id: rideId }, { $set: { status: 'cancelled_by_system' } });
      locationStore.remove(pilot.id);
    }
    expect(seen.accepted + seen.offline).toBe(ROUNDS);
    console.info('offline vs accept races:', seen);
  });
});
