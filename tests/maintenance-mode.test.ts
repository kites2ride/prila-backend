import { describe, expect, it } from 'vitest';
import { City } from '../src/modules/app/model.js';
import { runBatchOffer } from '../src/modules/dispatch/batchOffer.js';
import { locationStore } from '../src/modules/dispatch/locationStore.js';
import { Ride } from '../src/modules/rides/model.js';
import { app, setupTestApp } from './helpers.js';
import { call, completeRide, newPilot, newRider, PICKUP, DROP, setFare } from './flow.js';

/**
 * Maintenance drains the system: nothing new starts (booking, estimate, going online, new offer batches),
 * but a ride that is already live can still finish (arrived -> start -> complete) or be cancelled.
 */
setupTestApp();

async function adminToken() {
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    payload: { email: 'ops@prila.local', password: 'adminpass' },
  });
  return login.json().data.accessToken as string;
}

async function setMaintenance(enabled: boolean) {
  const res = await app.inject({
    method: 'PATCH',
    url: '/api/v1/admin/config/maintenance',
    headers: { authorization: `Bearer ${await adminToken()}` },
    payload: { value: enabled ? { enabled: true, message: 'Upgrading Prila. Back by 6 AM.' } : { enabled: false } },
  });
  expect(res.statusCode, res.body).toBe(200);
}

async function quote(rider: { token: string }) {
  const city = await City.findOne();
  return call(rider.token, 'POST', '/rides/estimate', { serviceType: 'bike', pickup: PICKUP, drop: DROP, cityId: String(city!._id) });
}

/** Books with a known idempotency key and lets `pilot` accept. Returns ride id, PIN and the booking body. */
async function bookAndAccept(rider: { token: string }, pilot: { token: string }, key: string) {
  const est = await quote(rider);
  expect(est.statusCode, est.body).toBe(200);
  const quoteId = est.json().data.quoteId as string;
  const body = { quoteId, idempotencyKey: key, paymentMethod: 'cash' };
  const book = await call(rider.token, 'POST', '/rides', body);
  expect(book.statusCode, book.body).toBe(200);
  const rideId = book.json().data.id as string;
  const acc = await call(pilot.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: `acc-${key}` });
  expect(acc.statusCode, acc.body).toBe(200);
  return { rideId, pin: book.json().data.startOtp as string, body };
}

describe('maintenance mode draining', () => {
  it('blocks new bookings, estimates, going online and new offers, while live rides finish', async () => {
    await setFare();
    // Live before maintenance: one ride that will complete, one that will be cancelled.
    const riderA = await newRider();
    const pilotA = await newPilot();
    const a = await bookAndAccept(riderA, pilotA, 'maint-book-a');
    const riderB = await newRider();
    const pilotB = await newPilot();
    const b = await bookAndAccept(riderB, pilotB, 'maint-book-b');
    // An idle online pilot near pickup: would be offered any new ride.
    const idlePilot = await newPilot();
    // A quote taken before maintenance (the rider is already on the confirm screen).
    const riderC = await newRider();
    const est = await quote(riderC);
    expect(est.statusCode).toBe(200);
    const quoteIdC = est.json().data.quoteId as string;

    await setMaintenance(true);

    // New booking: 503 with the admin's message, and no ride row is created.
    const book = await call(riderC.token, 'POST', '/rides', { quoteId: quoteIdC, idempotencyKey: 'maint-book-c', paymentMethod: 'cash' });
    expect(book.statusCode).toBe(503);
    expect(book.json().error.code).toBe('MAINTENANCE_MODE');
    expect(book.json().error.message).toBe('Upgrading Prila. Back by 6 AM.');
    expect(await Ride.countDocuments({ riderId: riderC.id })).toBe(0);
    // Estimate is blocked too.
    const est2 = await quote(riderC);
    expect(est2.statusCode).toBe(503);
    expect(est2.json().error.code).toBe('MAINTENANCE_MODE');
    // A retry of a booking made BEFORE maintenance (same idempotency key) still gets its ride back.
    const retry = await call(riderA.token, 'POST', '/rides', a.body);
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json().data.id).toBe(a.rideId);

    // Going online: refused for a new pilot; going offline works without a live ride.
    const fresh = await newPilot({}, false);
    const on = await call(fresh.token, 'POST', '/pilot/online', { online: true, lat: PICKUP.lat, lng: PICKUP.lng });
    expect(on.statusCode).toBe(503);
    expect(on.json().error.code).toBe('MAINTENANCE_MODE');
    expect((await call(fresh.token, 'POST', '/pilot/online', { online: false, lat: PICKUP.lat, lng: PICKUP.lng })).statusCode).toBe(200);
    // A pilot on a live ride may re-assert online (app resume) so the trip is not disturbed.
    expect((await call(pilotA.token, 'POST', '/pilot/online', { online: true, lat: PICKUP.lat, lng: PICKUP.lng })).statusCode).toBe(200);

    // No new offers: a search that reaches its next batch ends as "no pilot found", nobody is offered.
    const riderD = await newRider();
    const city = await City.findOne();
    const searching = await Ride.create({
      status: 'searching', riderId: riderD.id, serviceType: 'bike', quoteId: 'q-maint-d', distanceM: 1000, durationSec: 100,
      fareTotalPaise: 10000, fare: { totalPaise: 10000 }, cityId: city!._id, startOtpHash: 'x',
      pickup: { location: { type: 'Point', coordinates: [PICKUP.lng, PICKUP.lat] } },
      drop: { location: { type: 'Point', coordinates: [DROP.lng, DROP.lat] } },
      searchStartedAt: new Date(), searchExpiresAt: new Date(Date.now() + 120_000),
    } as never);
    await runBatchOffer(app, String(searching._id));
    const ended = await Ride.findById(searching._id).lean();
    expect(ended?.status).toBe('no_pilot_found');
    expect(ended?.offeredPilotIds ?? []).toHaveLength(0);
    expect(ended?.dispatchLog?.at(-1)).toMatchObject({ event: 'no_pilot_found', note: 'maintenance' });
    expect(locationStore.get(idlePilot.id)?.status).toBe('idle');
    expect((await call(idlePilot.token, 'GET', '/pilot/rides/offers')).json().data.items).toHaveLength(0);
    // Raising the fare cannot re-open the search either.
    const boost = await call(riderD.token, 'POST', `/rides/${searching._id}/boost`, { boostPaise: 1000 });
    expect(boost.statusCode).toBe(503);
    expect(boost.json().error.code).toBe('MAINTENANCE_MODE');

    // The live ride finishes: status, arrived -> start -> complete.
    expect((await call(riderA.token, 'GET', '/rides/active')).json().data.ride.id).toBe(a.rideId);
    expect((await call(pilotA.token, 'POST', '/pilot/location', { lat: PICKUP.lat, lng: PICKUP.lng })).statusCode).toBe(200);
    const arr = await call(pilotA.token, 'POST', `/pilot/rides/${a.rideId}/arrived`);
    expect(arr.statusCode, arr.body).toBe(200);
    const st = await call(pilotA.token, 'POST', `/pilot/rides/${a.rideId}/start`, { otp: a.pin, idempotencyKey: 'maint-start-a' });
    expect(st.statusCode, st.body).toBe(200);
    const done = await completeRide(pilotA, a.rideId);
    expect(done.statusCode, done.body).toBe(200);
    expect(['completed', 'paid']).toContain((await Ride.findById(a.rideId).lean())?.status);
    // ...and can be rated.
    expect((await call(riderA.token, 'POST', `/rides/${a.rideId}/rate`, { rating: 5 })).statusCode).toBe(200);

    // The other live ride can still be cancelled by the rider.
    const cancel = await call(riderB.token, 'POST', `/rides/${b.rideId}/cancel`, { reasonCode: 'PLAN_CHANGED' });
    expect(cancel.statusCode, cancel.body).toBe(200);
    expect((await Ride.findById(b.rideId).lean())?.status).toBe('cancelled_by_rider');

    // Maintenance off: booking and going online work again.
    await setMaintenance(false);
    expect((await call(fresh.token, 'POST', '/pilot/online', { online: true, lat: PICKUP.lat, lng: PICKUP.lng })).statusCode).toBe(200);
    const est3 = await quote(riderC);
    expect(est3.statusCode, est3.body).toBe(200);
    const again = await call(riderC.token, 'POST', '/rides', {
      quoteId: est3.json().data.quoteId, idempotencyKey: 'maint-book-c2', paymentMethod: 'cash',
    });
    expect(again.statusCode, again.body).toBe(200);
  });
});
