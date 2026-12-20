import { expect } from 'vitest';
import { City, FareRule } from '../src/modules/app/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { Ride } from '../src/modules/rides/model.js';
import { app, DONE_PROFILE } from './helpers.js';

/** Shared builders for the hardening suites (real HTTP all the way: book -> accept -> arrived -> start). */
export const PICKUP = { lat: 17.9689, lng: 79.5941, name: 'Hanamkonda Chowrasta' };
export const DROP = { lat: 17.97, lng: 79.6, name: 'Warangal Fort' };

let seq = 0;
export const nextSeq = () => seq++;

export function call(token: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: object) {
  return app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
}

export async function newRider(extra: object = {}) {
  const r = await Rider.create({ ...DONE_PROFILE, phone: `97${String(10_000_000 + seq++).slice(1)}`, name: 'Sita', ...extra });
  return { id: String(r._id), token: app.jwt.sign({ sub: String(r._id), typ: 'access' }) };
}

/** An approved pilot who is online at PICKUP (so the server tracks their location). */
export async function newPilot(extra: object = {}, online = true) {
  const city = await City.findOne();
  const p = await Pilot.create({
    phone: `96${String(10_000_000 + seq++).slice(1)}`,
    status: 'active',
    name: 'Pilot',
    vehicleType: 'bike',
    vehicleNumber: `TS03AB${3000 + seq}`,
    kycStatus: 'approved',
    cityId: city!._id,
    ...extra,
  });
  const token = app.jwt.sign({ sub: String(p._id), typ: 'pilot' });
  if (online) expect((await call(token, 'POST', '/pilot/online', { online: true, lat: PICKUP.lat, lng: PICKUP.lng })).statusCode).toBe(200);
  return { id: String(p._id), token };
}

export async function setFare() {
  const city = await City.findOne();
  await FareRule.findOneAndUpdate(
    { cityId: city!._id, serviceType: 'bike' },
    {
      cityId: city!._id, serviceType: 'bike', version: 1, baseFarePaise: 10000, perKmPaise: 0, perMinutePaise: 0,
      minimumFarePaise: 10000, nightMultiplier: 1, surgeMultiplier: 1, waitingPerMinutePaise: 0,
      cancellationFeePaise: 0, platformFeePaise: 0,
    },
    { upsert: true },
  );
  return city!;
}

export async function estimateAndBook(
  rider: { token: string },
  opts: { paymentMethod?: 'cash' | 'upi'; couponCode?: string; quoteId?: string } = {},
) {
  const city = await City.findOne();
  let quoteId = opts.quoteId;
  if (!quoteId) {
    const est = await call(rider.token, 'POST', '/rides/estimate', {
      serviceType: 'bike', pickup: PICKUP, drop: DROP, cityId: String(city!._id), ...(opts.couponCode ? { couponCode: opts.couponCode } : {}),
    });
    expect(est.statusCode, est.body).toBe(200);
    quoteId = est.json().data.quoteId as string;
  }
  return call(rider.token, 'POST', '/rides', { quoteId, idempotencyKey: `book-${seq++}-hard`, paymentMethod: opts.paymentMethod ?? 'cash' });
}

/** Books, accepts and (optionally) marks arrived + starts. Returns the ids and the rider's start PIN. */
export async function runRide(rider: { token: string }, pilot: { token: string }, upTo: 'accepted' | 'started' = 'started') {
  await setFare();
  const book = await estimateAndBook(rider);
  expect(book.statusCode, book.body).toBe(200);
  const rideId = book.json().data.id as string;
  const pin = book.json().data.startOtp as string;
  expect((await call(pilot.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: `acc-${seq++}-hard` })).statusCode).toBe(200);
  if (upTo === 'accepted') return { rideId, pin };
  const arr = await call(pilot.token, 'POST', `/pilot/rides/${rideId}/arrived`);
  expect(arr.statusCode, arr.body).toBe(200);
  const st = await call(pilot.token, 'POST', `/pilot/rides/${rideId}/start`, { otp: pin, idempotencyKey: `st-${seq++}-hard` });
  expect(st.statusCode, st.body).toBe(200);
  return { rideId, pin };
}

export const completeRide = (pilot: { token: string }, rideId: string, body: object = {}) =>
  call(pilot.token, 'POST', `/pilot/rides/${rideId}/complete`, { idempotencyKey: `dn-${seq++}-hard`, ...body });

/** A ride row written directly (no flow), for money / privacy checks. */
export async function seedRideDoc(o: Record<string, unknown>) {
  const city = await City.findOne();
  const pt = { type: 'Point' as const, coordinates: [PICKUP.lng, PICKUP.lat] };
  return Ride.create({
    status: 'completed',
    serviceType: 'bike',
    quoteId: `q-${seq++}-seed`,
    cityId: city!._id,
    pickup: { name: 'A', location: pt },
    drop: { name: 'B', location: { type: 'Point', coordinates: [DROP.lng, DROP.lat] } },
    distanceM: 1000,
    durationSec: 300,
    fareTotalPaise: 10000,
    fare: { totalPaise: 10000, platformFeePaise: 0, configVersion: 7 },
    paymentMethod: 'cash',
    paymentStatus: 'paid',
    ...o,
  } as never);
}
