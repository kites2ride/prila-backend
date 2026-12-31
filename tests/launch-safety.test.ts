import { describe, expect, it } from 'vitest';
import { City, ConfigSingleton } from '../src/modules/app/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { runBatchOffer } from '../src/modules/dispatch/batchOffer.js';
import { getDispatchConfig } from '../src/modules/dispatch/config.js';
import { invalidatePilotProfile, markPilotOffline } from '../src/modules/dispatch/intake.js';
import { toCell } from '../src/modules/dispatch/h3.js';
import { locationStore } from '../src/modules/dispatch/locationStore.js';
import { RiderPilotBlock, blockedPilotIds } from '../src/modules/rides/cancelPolicy.js';
import { haversineM } from '../src/modules/rides/geo.js';
import { Ride } from '../src/modules/rides/model.js';
import { areaOf } from '../src/modules/rides/pastPlace.js';
import { SafetyAlert, SosAlert } from '../src/modules/sos/model.js';
import { configCache } from '../src/lib/cache.js';
import { app, setupTestApp } from './helpers.js';
import { call, estimateAndBook, newPilot, newRider, nextSeq, PICKUP, runRide, seedRideDoc, setFare } from './flow.js';

/** Launch-blocking safety fixes: each test replays the attack found in the security audit. */
setupTestApp();

const clearStore = () => locationStore.listAll().forEach((p) => locationStore.remove(p.pilotId));
const shakthiCity = () => City.updateMany({}, { $set: { shakthiEnabled: true } });
const woman = () => newPilot({ gender: 'female' });
const adminToken = async () =>
  (await app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' } })).json().data
    .accessToken as string;

async function placePilot(id: string, at: { lat: number; lng: number }, over: object = {}) {
  const cfg = await getDispatchConfig();
  locationStore.upsert({ ...locationStore.get(id)!, ...at, cell: toCell(at.lat, at.lng, cfg.h3Resolution), updatedAt: Date.now(), ...over });
}

/* ───────────────────────── 1. women pilots cannot be located ───────────────────────── */

describe('women-pilot availability on /pilots/nearby', () => {
  const nearby = (token: string, at: { lat: number; lng: number }, extra = '') =>
    call(token, 'GET', `/pilots/nearby?lat=${at.lat}&lng=${at.lng}&serviceType=bike${extra}`);
  const count = async (token: string, at: { lat: number; lng: number }, extra = '') => {
    const res = await nearby(token, at, extra);
    expect(res.statusCode, res.body).toBe(200);
    return res.json().data.shaktiPilotsNearbyCount as number;
  };

  it('only a rider who can book Shakthi gets an answer, and never a count', async () => {
    clearStore();
    await shakthiCity();
    await woman();
    await woman();
    await woman();
    const eligible = await newRider({ gender: 'female' });
    expect(await count(eligible.token, PICKUP)).toBe(1); // three are here: "yes", not "3"
    for (const gender of ['male', 'other', 'unspecified']) expect(await count((await newRider({ gender })).token, PICKUP)).toBe(0);
    expect(await count((await newRider({ gender: 'female', shakthiBlocked: true })).token, PICKUP)).toBe(0);
    await City.updateMany({}, { $set: { shakthiEnabled: false } });
    expect(await count(eligible.token, PICKUP)).toBe(0);
  });

  it('a client radius changes nothing (the trilateration tool is gone)', async () => {
    clearStore();
    await shakthiCity();
    const w = await woman();
    await placePilot(w.id, { lat: PICKUP.lat + 0.02, lng: PICKUP.lng }); // ~2.2 km away
    const rider = await newRider({ gender: 'female' });
    for (const r of ['0.1', '0.5', '2', '10', '9999', 'abc']) expect(await count(rider.token, PICKUP, `&radiusKm=${r}`)).toBe(1);
  });

  it('answers per ~1 km square: probing inside a square, or a pilot moving inside hers, never changes the answer', async () => {
    clearStore();
    await shakthiCity();
    const w = await woman();
    const { shakthiPilotNearby } = await import('../src/modules/dispatch/nearby.js');
    const ask = (lat: number, lng: number) => shakthiPilotNearby({ lat, lng, serviceType: 'bike' });
    // Walk away from her north to find the edge of the range, in ~11 m steps, from two places inside the same squares.
    const edge = async (real: { lat: number; lng: number }) => {
      await placePilot(w.id, real);
      for (let i = 0; i < 800; i++) if (!(await ask(17.97 + i * 0.0001, 79.59))) return 17.97 + i * 0.0001;
      return null;
    };
    const a = await edge({ lat: 17.9661, lng: 79.5861 });
    const b = await edge({ lat: 17.9739, lng: 79.5939 }); // ~1.2 km from the first spot, same square
    expect(a).not.toBeNull();
    expect(a).toBe(b); // the edge says "that square", nothing about where in it she is
  });

  it('is limited per rider, and one rider using it up does not affect another on the same IP', async () => {
    clearStore();
    const greedy = await newRider({ gender: 'female' });
    const other = await newRider({ gender: 'female' });
    const codes: number[] = [];
    for (let i = 0; i < 31; i++) codes.push((await nearby(greedy.token, PICKUP)).statusCode);
    expect(codes.slice(0, 30).every((c) => c === 200)).toBe(true);
    expect(codes[30]).toBe(429);
    expect((await nearby(other.token, PICKUP)).statusCode).toBe(200);
  });

  it('who is on the general map depends only on the rounded position riders already see', async () => {
    clearStore();
    const p = await newPilot();
    const rider = await newRider();
    const at = { lat: PICKUP.lat + 0.04496, lng: PICKUP.lng }; // right at the 5 km edge
    const shown = async (lat: number) => {
      await placePilot(p.id, { lat, lng: at.lng });
      return ((await nearby(rider.token, PICKUP)).json().data.pilots as unknown[]).length;
    };
    const r = Math.round(at.lat * 1000) / 1000;
    expect(await shown(r - 0.0004)).toBe(await shown(r + 0.0004));
  });
});

/* ───────────────────────── 2. Shakthi abuse ───────────────────────── */

describe('a rider who may no longer use Shakthi cannot get back into the pool', () => {
  async function blockedWithOldRide() {
    clearStore();
    await shakthiCity();
    const rider = await newRider({ gender: 'female' });
    const pilot = await woman();
    const ride = await seedRideDoc({
      riderId: rider.id, status: 'no_pilot_found', shakthiRequested: true, paymentStatus: 'unpaid', fare: { totalPaise: 5000 }, fareTotalPaise: 5000,
    });
    await Rider.updateOne({ _id: rider.id }, { $set: { shakthiBlocked: true } });
    return { rider, pilot, rideId: String(ride._id) };
  }
  const offered = async (token: string, rideId: string) => (await call(token, 'GET', '/pilot/rides/offers')).body.includes(rideId);

  it('raising the fare on an old women-only ride is refused; nothing is offered', async () => {
    const s = await blockedWithOldRide();
    const res = await call(s.rider.token, 'POST', `/rides/${s.rideId}/boost`, { boostPaise: 1000 });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('SHAKTHI_BLOCKED');
    const ride = (await Ride.findById(s.rideId))!;
    expect(ride.status).toBe('no_pilot_found');
    expect(ride.fareTotalPaise).toBe(5000);
    expect(await offered(s.pilot.token, s.rideId)).toBe(false);
    // The same ride works again once ops lift the block (the gate is the block, not the ride).
    await Rider.updateOne({ _id: s.rider.id }, { $set: { shakthiBlocked: false } });
    expect((await call(s.rider.token, 'POST', `/rides/${s.rideId}/boost`, { boostPaise: 1000 })).statusCode).toBe(200);
    expect(await offered(s.pilot.token, s.rideId)).toBe(true);
  });

  it.each([
    ['blocked', { shakthiBlocked: true }],
    ['gender corrected by ops', { gender: 'male' }],
  ])('a search already running (or resumed after a restart) ends without an offer: %s', async (_n, change) => {
    clearStore();
    await shakthiCity();
    const rider = await newRider({ gender: 'female' });
    const pilot = await woman();
    const ride = await seedRideDoc({
      riderId: rider.id, status: 'searching', shakthiRequested: true, riderGender: 'female', paymentStatus: 'unpaid', searchStartedAt: new Date(),
      searchExpiresAt: new Date(Date.now() + 60_000),
    });
    await Rider.updateOne({ _id: rider.id }, { $set: change });
    await runBatchOffer(app, String(ride._id));
    expect((await Ride.findById(ride._id))!.status).toBe('no_pilot_found');
    expect(await offered(pilot.token, String(ride._id))).toBe(false);
    expect(locationStore.get(pilot.id)!.status).toBe('idle');
  });

  it('"find another Captain" and a pilot cancelling do not pass the ride to the next woman pilot', async () => {
    for (const via of ['rider', 'pilot'] as const) {
      clearStore();
      await shakthiCity();
      const rider = await newRider({ gender: 'female' });
      const first = await woman();
      const next = await woman();
      const ride = await seedRideDoc({ riderId: rider.id, pilotId: first.id, status: 'pilot_arriving', shakthiRequested: true, riderGender: 'female', paymentStatus: 'unpaid' });
      const id = String(ride._id);
      await Rider.updateOne({ _id: rider.id }, { $set: { shakthiBlocked: true } });
      if (via === 'rider') {
        const res = await call(rider.token, 'POST', `/rides/${id}/cancel`, { reasonCode: 'CAPTAIN_NOT_MOVING', rematch: true });
        expect(res.statusCode).toBe(403);
        expect((await Ride.findById(id))!.status).toBe('pilot_arriving'); // still cancellable the normal way
        expect((await call(rider.token, 'POST', `/rides/${id}/cancel`, { reasonCode: 'CAPTAIN_NOT_MOVING' })).statusCode).toBe(200);
      } else {
        expect((await call(first.token, 'POST', `/pilot/rides/${id}/cancel`, { reasonCode: 'personal_emergency' })).statusCode).toBe(200);
        expect((await Ride.findById(id))!.status).toBe('no_pilot_found');
      }
      expect(await offered(next.token, id)).toBe(false);
    }
  });

  it('the fallback dispatcher (dispatch.enabled = false) has the same gate', async () => {
    const s = await blockedWithOldRide();
    const doc = await ConfigSingleton.findOne({ key: 'dispatch' });
    await ConfigSingleton.updateOne({ key: 'dispatch' }, { $set: { value: { ...(doc!.value as object), enabled: false } } });
    configCache.clear();
    const first = await woman();
    const ride = await seedRideDoc({ riderId: s.rider.id, pilotId: first.id, status: 'pilot_arriving', shakthiRequested: true, riderGender: 'female', paymentStatus: 'unpaid' });
    expect((await call(first.token, 'POST', `/pilot/rides/${ride._id}/cancel`, { reasonCode: 'personal_emergency' })).statusCode).toBe(200);
    expect((await Ride.findById(ride._id))!.status).toBe('no_pilot_found');
  });
});

describe('"wrong pilot" reports', () => {
  async function report(rider: { id: string; token: string }, pilot: { id: string }) {
    const ride = await seedRideDoc({ riderId: rider.id, pilotId: pilot.id, status: 'pilot_arriving', shakthiRequested: true, paymentStatus: 'unpaid' });
    const res = await call(rider.token, 'POST', `/rides/${ride._id}/cancel`, { reasonCode: 'PILOT_IDENTITY_MISMATCH' });
    expect(res.statusCode, res.body).toBe(200); // the rider can always get out, free of charge
    expect((await Ride.findById(ride._id))!).toMatchObject({ status: 'cancelled_by_rider', cancellationFeePaise: 0 });
  }
  const paused = async (id: string) => (await Pilot.findById(id))!.safetyPaused === true;

  it('one rider cannot switch women pilots off one by one', async () => {
    await shakthiCity();
    const rider = await newRider({ gender: 'female' });
    const pilots = [await woman(), await woman(), await woman(), await woman()];
    for (const p of pilots) await report(rider, p);
    for (const p of pilots) {
      expect(await paused(p.id)).toBe(false);
      expect(locationStore.get(p.id)?.online).toBe(true);
    }
    const alerts = await SafetyAlert.find({ riderId: rider.id }).sort({ createdAt: 1 }).lean();
    // Every report still reaches ops; past the limit it is marked as a repeat reporter and cannot help to pause anyone.
    expect(alerts.map((a) => a.severity)).toEqual(['high', 'high', 'medium', 'medium']);
    expect(alerts.map((a) => a.countsTowardPause)).toEqual([true, true, false, false]);
    expect(alerts[3]!.note).toContain('Repeat reporter');
    // A second person reporting one of the pilots only named by an uncounted report does not pause her either.
    await report(await newRider({ gender: 'female' }), pilots[3]!);
    expect(await paused(pilots[3]!.id)).toBe(false);
  });

  it('two different riders take the pilot offline; the same rider twice does not', async () => {
    await shakthiCity();
    const pilot = await woman();
    const a = await newRider({ gender: 'female' });
    await report(a, pilot);
    await report(a, pilot);
    expect(await paused(pilot.id)).toBe(false);
    await report(await newRider({ gender: 'female' }), pilot);
    expect(await paused(pilot.id)).toBe(true);
    expect((await call(pilot.token, 'POST', '/pilot/online', { online: true, ...PICKUP })).json().error.code).toBe('SAFETY_PAUSED');
  });

  it('reports ops already closed do not count again', async () => {
    await shakthiCity();
    const pilot = await woman();
    await report(await newRider({ gender: 'female' }), pilot);
    expect((await call(await adminToken(), 'POST', `/admin/pilots/${pilot.id}/unpause`)).statusCode).toBe(200);
    await report(await newRider({ gender: 'female' }), pilot);
    expect(await paused(pilot.id)).toBe(false);
  });

  it('the two are never matched again: a permanent block, not the 30-minute one', async () => {
    clearStore();
    await shakthiCity();
    const rider = await newRider({ gender: 'female' });
    const pilot = await woman();
    await report(rider, pilot);
    const block = (await RiderPilotBlock.findOne({ riderId: rider.id, pilotId: pilot.id }).lean())!;
    expect(block.expiresAt.getTime()).toBeGreaterThan(Date.now() + 50 * 365 * 86_400_000);
    expect(await blockedPilotIds(rider.id)).toEqual([pilot.id]);
    await setFare();
    const book = await estimateAndBook(rider); // a normal ride: she is the only pilot around
    expect(book.statusCode, book.body).toBe(200);
    expect((await call(pilot.token, 'GET', '/pilot/rides/offers')).body).not.toContain(book.json().data.id);
  });
});

/* ───────────────────────── 3. no retaliation for a bad rating ───────────────────────── */

describe('what a pilot can see of past rides', () => {
  const pickup = { name: 'Sri Sai Residency', address: 'H.No 2-5-101, Sri Sai Residency, Hunter Rd, Hanamkonda, Warangal, Telangana 506001, India', location: { type: 'Point', coordinates: [79.594123, 17.968945] } };
  const drop = { name: 'D-Mart', address: 'D-Mart, Fort Road, Shiva Nagar, Warangal, Telangana 506002, India', location: { type: 'Point', coordinates: [79.601234, 17.97111] } };
  const LEAKS = ['Residency', 'Hunter', '2-5-101', 'D-Mart', 'Fort Road', '79.594123', '17.968945', '79.601234', '17.97111', 'encoded-route', '506001'];

  async function ratedRide(status = 'paid') {
    const rider = await newRider();
    const pilot = await newPilot();
    const ride = await seedRideDoc({
      riderId: rider.id, pilotId: pilot.id, status, pickup, drop, routePolyline: 'encoded-route',
      lastPilotLocation: { type: 'Point', coordinates: [79.601234, 17.97111] },
    });
    return { rider, pilot, id: String(ride._id) };
  }

  it('no rating and no exact address in history, ride details or the rate response', async () => {
    const s = await ratedRide();
    expect((await call(s.rider.token, 'POST', `/rides/${s.id}/rate`, { rating: 1, tags: ['rude'] })).statusCode).toBe(200);
    const views = [
      (await call(s.pilot.token, 'GET', '/pilot/rides')).body,
      (await call(s.pilot.token, 'GET', `/pilot/rides/${s.id}`)).body,
      (await call(s.pilot.token, 'POST', `/pilot/rides/${s.id}/rate`, { rating: 5, tags: [] })).body,
    ];
    for (const body of views) {
      expect(body).toContain(s.id);
      expect(body).not.toContain('pilotRating');
      expect(body).not.toContain('rude');
      for (const leak of LEAKS) expect(body, leak).not.toContain(leak);
    }
    const item = JSON.parse(views[0]!).data.items[0];
    expect(item.pickup).toMatchObject({ name: 'Hanamkonda, Warangal', address: '', location: { coordinates: [79.59, 17.97] } });
    expect(item.drop.name).toBe('Shiva Nagar, Warangal');
    expect(item).toMatchObject({ routePolyline: null, lastPilotLocation: null, fareTotalPaise: 10000 });
  });

  it('/pilot/reviews is totals only; admin still sees each review; the rider keeps their own full record', async () => {
    const s = await ratedRide();
    await call(s.rider.token, 'POST', `/rides/${s.id}/rate`, { rating: 2, tags: [] });
    const mine = await call(s.pilot.token, 'GET', '/pilot/reviews');
    expect(mine.json().data).toMatchObject({ items: [], count: 1, average: 2, breakdown: { '2': 1 } });
    expect(mine.body).not.toContain(s.id);
    const admin = await call(await adminToken(), 'GET', `/admin/pilots/${s.pilot.id}/reviews`);
    expect(admin.json().data.items).toEqual([expect.objectContaining({ rideId: s.id, rating: 2 })]);
    const rider = (await call(s.rider.token, 'GET', `/rides/${s.id}`)).json().data;
    expect(rider).toMatchObject({ pilotRating: 2, pickup: { address: pickup.address } });
  });

  it('a complaint about the pilot is not shown to them, in the reason or the timeline', async () => {
    const rider = await newRider();
    const pilot = await newPilot();
    const ride = await seedRideDoc({ riderId: rider.id, pilotId: pilot.id, status: 'pilot_arriving', paymentStatus: 'unpaid', pickup, drop });
    await Ride.updateOne({ _id: ride._id }, { $push: { timeline: { at: new Date(), from: 'pilot_assigned', to: 'searching', actor: 'rider', note: 'rider_rematch:CAPTAIN_ASKED_EXTRA_MONEY' } } });
    expect((await call(rider.token, 'POST', `/rides/${ride._id}/cancel`, { reasonCode: 'CAPTAIN_ASKED_EXTRA_MONEY' })).statusCode).toBe(200);
    const seen = await call(pilot.token, 'GET', `/pilot/rides/${ride._id}`);
    expect(seen.json().data.status).toBe('cancelled_by_rider');
    expect(seen.body).not.toContain('CAPTAIN_ASKED_EXTRA_MONEY');
    expect((await call(rider.token, 'GET', `/rides/${ride._id}`)).json().data.cancelReasonCode).toBe('CAPTAIN_ASKED_EXTRA_MONEY');
  });

  it('during the trip the pilot has the exact places', async () => {
    const s = await ratedRide('in_progress');
    const live = (await call(s.pilot.token, 'GET', `/pilot/rides/${s.id}`)).json().data;
    expect(live).toMatchObject({ pickup: { address: pickup.address }, drop: { name: 'D-Mart' }, routePolyline: 'encoded-route' });
    expect(live.drop.location.coordinates).toEqual([79.601234, 17.97111]);
  });

  it('areaOf keeps the area and drops anything more exact', () => {
    expect(areaOf('Hanamkonda, Telangana, India')).toBe('Hanamkonda');
    expect(areaOf('693V+VRX, Kazipet, Telangana 506003, India')).toBe('Kazipet');
    expect(areaOf('Ravi house, Warangal')).toBe('Warangal');
    expect(areaOf('హనుమకొండ, వరంగల్, తెలంగాణ 506001, భారతదేశం')).toBe('వరంగల్');
    for (const none of ['', undefined, null, '12-3-45', 'Hunter Road', 'Flat 4, 2nd Lane']) expect(areaOf(none)).toBe('');
  });
});

/* ───────────────────────── 4. SOS behind one mobile-carrier IP ───────────────────────── */

describe('SOS is never blocked by other people on the same IP (CGNAT)', () => {
  const SHARED_IP = '49.37.20.9';
  const from = (token: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: payload as never, remoteAddress: SHARED_IP });

  it('works when the IP has used up every per-IP limit, for riders, pilots, pings, token refresh and admins', async () => {
    const noisy = await newRider();
    for (let done = 0; done < 320; done += 40) await Promise.all(Array.from({ length: 40 }, () => from(noisy.token, 'GET', '/rider/me')));
    expect((await from(noisy.token, 'GET', '/rider/me')).statusCode).toBe(429); // the IP really is over the global limit
    // The noisy account also burns its own SOS budget.
    for (let i = 0; i < 25; i++) await from(noisy.token, 'POST', '/sos/trigger', { lat: 17.9, lng: 79.5 });
    expect((await from(noisy.token, 'POST', '/sos/trigger', { lat: 17.9, lng: 79.5 })).statusCode).toBe(429);

    const victim = await newRider();
    const sos = await from(victim.token, 'POST', '/sos/trigger', { lat: 17.96, lng: 79.59 });
    expect(sos.statusCode, sos.body).toBe(201);
    expect((await from(victim.token, 'PATCH', `/sos/${sos.json().data.id}/location`, { lat: 17.961, lng: 79.59 })).statusCode).toBe(200);
    expect((await from((await newRider()).token, 'POST', '/sos', { lat: 17.96, lng: 79.59 })).statusCode).toBe(200);
    expect((await from((await newPilot()).token, 'POST', '/sos/trigger', { lat: 17.96, lng: 79.59 })).statusCode).toBe(201);
    const admin = await adminToken();
    expect((await from(admin, 'GET', '/admin/sos')).statusCode).toBe(200);
    expect((await from(admin, 'PATCH', `/admin/sos/${sos.json().data.id}`, { status: 'ACKNOWLEDGED' })).statusCode).toBe(200);
  });

  it('repeat taps are one alert, and each account is still throttled', async () => {
    const rider = await newRider();
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push((await from(rider.token, 'POST', '/sos/trigger', { lat: 17.9, lng: 79.5 })).statusCode);
    expect(codes[0]).toBe(201);
    expect(codes.slice(1, 20).every((c) => c === 200)).toBe(true);
    expect(codes[20]).toBe(429);
    expect(await SosAlert.countDocuments({ userId: rider.id })).toBe(1);
  });

  it('refreshing an expired session (needed before the SOS call) is counted per account too', async () => {
    const login = async () => {
      const phone = `98${String(20_000_000 + nextSeq()).slice(1)}0`;
      const otp = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/request', payload: { phone, app: 'customer' } });
      const res = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/verify', payload: { phone, app: 'customer', code: otp.json().data.debugCode } });
      return res.json().data.refreshToken as string;
    };
    const spam = await login();
    for (let i = 0; i < 31; i++) await from('', 'POST', '/auth/refresh', { refreshToken: spam });
    expect((await from('', 'POST', '/auth/refresh', { refreshToken: spam })).statusCode).toBe(429);
    for (let i = 0; i < 31; i++) await from('', 'POST', '/auth/refresh', { refreshToken: 'not-a-real-token' });
    expect((await from('', 'POST', '/auth/refresh', { refreshToken: 'not-a-real-token' })).statusCode).toBe(429); // junk stays per IP
    expect((await from('', 'POST', '/auth/refresh', { refreshToken: await login() })).statusCode).toBe(200);
  });
});

/* ───────────────────────── 6. "arrived" from 3 km away ───────────────────────── */

describe('arrived cannot be faked from far away', () => {
  const FAR = { lat: PICKUP.lat + 0.027, lng: PICKUP.lng }; // ~3 km
  async function acceptedFarAway() {
    clearStore();
    // The default search area ends at ~2 km; ops can widen it, and then a pilot 3 km away gets the offer.
    const doc = await ConfigSingleton.findOne({ key: 'dispatch' });
    await ConfigSingleton.updateOne({ key: 'dispatch' }, { $set: { value: { ...(doc!.value as object), maxRingK: 8, maxPickupDistanceM: 5000 } } });
    configCache.clear();
    const rider = await newRider();
    const pilot = await newPilot({}, false);
    expect((await call(pilot.token, 'POST', '/pilot/online', { online: true, ...FAR })).statusCode).toBe(200);
    const { rideId, pin } = await runRide(rider, pilot, 'accepted');
    expect(haversineM(FAR, PICKUP)).toBeGreaterThan(2900);
    const arrived = () => call(pilot.token, 'POST', `/pilot/rides/${rideId}/arrived`, { lat: PICKUP.lat, lng: PICKUP.lng });
    const online = (on: boolean, at: { lat: number; lng: number } = PICKUP) => call(pilot.token, 'POST', '/pilot/online', { online: on, lat: at.lat, lng: at.lng });
    /** Offline mid-trip: the toggle refuses it (409 ACTIVE_RIDE), but an accept right after going offline still ends up here. */
    const forceOffline = async () => {
      await Pilot.updateOne({ _id: pilot.id }, { $set: { online: false, idle: false } });
      invalidatePilotProfile(pilot.id);
      markPilotOffline(pilot.id);
    };
    const ping = (at: { lat: number; lng: number }, extra: object = {}) => call(pilot.token, 'POST', '/pilot/location', { lat: at.lat, lng: at.lng, ...extra });
    const refused = async () => {
      const res = await arrived();
      expect(res.statusCode, res.body).toBe(400);
      expect(['PILOT_TOO_FAR_FROM_PICKUP', 'PILOT_LOCATION_STALE']).toContain(res.json().error.code);
      const ride = (await Ride.findById(rideId))!;
      expect(ride.status).toBe('pilot_arriving');
      expect(ride.arrivedAt ?? null).toBeNull(); // paid waiting did not start
    };
    return { rider, pilot, rideId, pin, arrived, online, forceOffline, ping, refused };
  }

  it('switching offline and "online at the pickup" (the audit attack) is refused', async () => {
    const s = await acceptedFarAway();
    await s.refused();
    const off = await s.online(false, FAR);
    expect(off.statusCode, off.body).toBe(409);
    expect(off.json().error.code).toBe('ACTIVE_RIDE');
    expect((await s.online(true)).statusCode).toBe(200);
    await s.refused();
    // Same result for a pilot who did end up offline during the trip.
    await s.forceOffline();
    expect((await s.online(true)).statusCode).toBe(200);
    await s.refused();
    // The claimed point is stored nowhere, so it cannot become the reference for the next try either.
    expect((await Pilot.findById(s.pilot.id))!.location!.coordinates[1]).toBeCloseTo(FAR.lat, 4);
    await s.forceOffline();
    await s.online(true);
    await s.refused();
  });

  it('pings sent while offline are checked like any other', async () => {
    const s = await acceptedFarAway();
    await s.forceOffline();
    await s.ping(PICKUP);
    await s.ping(PICKUP);
    await s.refused();
    expect((await Ride.findById(s.rideId))!.lastPilotLocation?.coordinates?.[1] ?? FAR.lat).toBeCloseTo(FAR.lat, 4);
  });

  it('losing the live entry (server restart) does not help', async () => {
    const s = await acceptedFarAway();
    clearStore();
    await s.ping(PICKUP);
    await s.refused();
    await s.forceOffline();
    clearStore();
    await s.ping(PICKUP);
    await s.refused();
  });

  it('a phone clock set ahead does not buy travel time', async () => {
    const s = await acceptedFarAway();
    // 1.4 km in the 29 s the phone claims to be ahead is under the ping speed limit; in real time it is a jump.
    await placePilot(s.pilot.id, { lat: PICKUP.lat + 0.0126, lng: PICKUP.lng });
    await s.ping(PICKUP, { recordedAt: Date.now() + 29_000 });
    await s.refused();
  });

  it('going quiet for a minute and appearing at the pickup is refused: nobody drives 3 km that fast', async () => {
    const s = await acceptedFarAway();
    const minuteAgo = Date.now() - 60_000;
    locationStore.setStatus(s.pilot.id, 'on_ride', { updatedAt: minuteAgo });
    await Ride.updateOne({ _id: s.rideId }, { $set: { 'timeline.$[].at': new Date(minuteAgo) } });
    expect((await s.ping(PICKUP)).json().data.ok).toBe(true); // slower than the 200 km/h ping limit...
    await s.refused(); // ...but still not a possible drive since accepting
  });

  it('a real drive is accepted, also with an offline spell and a restart on the way', async () => {
    const s = await acceptedFarAway();
    const fiveMinAgo = new Date(Date.now() - 5 * 60_000);
    await Ride.updateOne({ _id: s.rideId }, { $set: { 'timeline.$[].at': fiveMinAgo } });
    locationStore.setStatus(s.pilot.id, 'on_ride', { updatedAt: fiveMinAgo.getTime() });
    await s.forceOffline();
    const half = { lat: PICKUP.lat + 0.013, lng: PICKUP.lng };
    await s.ping(half);
    expect((await Ride.findById(s.rideId))!.lastPilotLocation!.coordinates[1]).toBeCloseTo(half.lat, 5); // the rider still sees the vehicle
    expect(locationStore.get(s.pilot.id)).toMatchObject({ online: false, status: 'on_ride' });
    locationStore.setStatus(s.pilot.id, 'on_ride', { updatedAt: Date.now() - 2 * 60_000 });
    await s.ping({ lat: PICKUP.lat + 0.0008, lng: PICKUP.lng }); // ~90 m from the pickup
    const res = await s.arrived();
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.status).toBe('pilot_arrived');
    expect(res.json().data.arrivedAt).toBeTruthy();
  });

  it('151 m is too far, 140 m is fine, and the env var cannot be set above 150', async () => {
    const s = await acceptedFarAway();
    const at = (m: number) => ({ lat: PICKUP.lat + m / 111_195, lng: PICKUP.lng });
    await Ride.updateOne({ _id: s.rideId }, { $set: { 'timeline.$[].at': new Date(Date.now() - 10 * 60_000) } });
    await placePilot(s.pilot.id, at(153));
    await s.refused();
    await placePilot(s.pilot.id, at(140));
    expect((await s.arrived()).statusCode).toBe(200);
    const { validateEnvSafe } = await import('../src/config/env.js');
    const bad = (v: string) => validateEnvSafe({ ...process.env, PICKUP_ARRIVAL_GEOFENCE_METERS: v }).some((p) => p.startsWith('PICKUP_ARRIVAL_GEOFENCE_METERS'));
    expect(bad('151')).toBe(true);
    expect(bad('5000')).toBe(true);
    expect(bad('150')).toBe(false);
  });

  it('an offline pilot on a trip gets no offers, and is idle-free once the ride ends', async () => {
    const s = await acceptedFarAway();
    await s.forceOffline();
    const other = await newRider();
    const book = await estimateAndBook(other);
    expect((await Ride.findById(book.json().data.id))!.offeredPilotIds ?? []).toHaveLength(0);
    expect((await call(s.rider.token, 'POST', `/rides/${s.rideId}/cancel`, { reasonCode: 'PLAN_CHANGED' })).statusCode).toBe(200);
    expect(locationStore.get(s.pilot.id)?.online ?? false).toBe(false);

  });
});

describe('API responses and admin filters', () => {
  it('nothing personal may be cached, errors included; public settings keep their own cache time', async () => {
    const rider = await newRider();
    const pilot = await newPilot({}, false);
    const admin = await adminToken();
    for (const res of [
      await call(rider.token, 'GET', '/rider/me'),
      await call(pilot.token, 'GET', '/pilot/wallet'),
      await call(admin, 'GET', '/admin/cities'),
      await call(admin, 'GET', '/admin/fares?cityId=zzz'), // 400
      await app.inject({ method: 'GET', url: '/api/v1/rider/me' }), // 401
    ]) {
      expect(res.headers['cache-control']).toBe('no-store');
    }
    const open = await app.inject({ method: 'GET', url: '/api/v1/public/support-config' });
    expect(open.headers['cache-control']).toBe('public, max-age=300');
  });

  it('a malformed city id on zones / fares / commission is a 400, a real one still filters', async () => {
    const admin = await adminToken();
    const city = String((await City.findOne())!._id);
    for (const path of ['zones', 'fares', 'commission']) {
      for (const bad of ['zzz', '123', `${city}0`, `${city}&cityId=${city}`]) {
        const res = await call(admin, 'GET', `/admin/${path}?cityId=${bad}`);
        expect(res.statusCode, `${path} ${bad}`).toBe(400);
        expect(res.json().error.code).toBe('VALIDATION_ERROR');
      }
      expect((await call(admin, 'GET', `/admin/${path}?cityId=${city}`)).statusCode).toBe(200);
      expect((await call(admin, 'GET', `/admin/${path}`)).statusCode).toBe(200);
    }
    expect((await call(admin, 'GET', `/admin/commission?cityId=${city}`)).json().data.items).toHaveLength(1);
    expect((await call(admin, 'GET', `/admin/commission?cityId=${'0'.repeat(24)}`)).json().data.items).toHaveLength(0);
    const fare = { serviceType: 'bike', baseFarePaise: 2000, perKmPaise: 800, perMinutePaise: 100, minimumFarePaise: 3000 };
    expect((await call(admin, 'PUT', '/admin/fares', { ...fare, cityId: 'zzz' })).statusCode).toBe(400);
    expect((await call(admin, 'POST', '/admin/fares/preview', { serviceType: 'bike', distanceM: 1000, durationSec: 60, cityId: 'zzz' })).statusCode).toBe(400);
    expect((await call(admin, 'PUT', '/admin/commission', { mode: 'percentage', value: 1000, cityId: 'zzz' })).statusCode).toBe(400);
  });
});
