import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { describe, expect, it } from 'vitest';
import { City, FareRule } from '../src/modules/app/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { decryptRidePin, generateRideCode, getOrCreateUserRidePin, hashRidePin, MAX_START_PIN_ATTEMPTS, verifyRidePin } from '../src/modules/auth/ridePin.js';
import { Ride } from '../src/modules/rides/model.js';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';

setupTestApp();

let seq = 0;
const PICKUP = { lat: 17.9689, lng: 79.5941, name: 'Hanamkonda Chowrasta' };
const DROP = { lat: 17.97, lng: 79.6, name: 'Warangal Fort' };

function call(token: string, method: 'GET' | 'POST', url: string, payload?: object) {
  return app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload });
}

async function newRider(extra: object = {}) {
  const r = await Rider.create({ ...DONE_PROFILE, phone: `97${String(10_000_000 + seq++).slice(1)}`, name: 'Sita', ...extra });
  return { id: String(r._id), token: app.jwt.sign({ sub: String(r._id), typ: 'access' }) };
}

async function newPilot() {
  const city = await City.findOne();
  const p = await Pilot.create({
    phone: `96${String(10_000_000 + seq++).slice(1)}`, status: 'active', name: 'Pilot', vehicleType: 'bike',
    vehicleNumber: `TS03AB${3000 + seq}`, kycStatus: 'approved', cityId: city!._id,
  });
  const token = app.jwt.sign({ sub: String(p._id), typ: 'pilot' });
  await call(token, 'POST', '/pilot/online', { online: true, lat: PICKUP.lat, lng: PICKUP.lng });
  return { id: String(p._id), token };
}

/** A ride the pilot has reached (pilot_arrived), with a start PIN hash built by the caller. */
async function arrivedRide(riderId: string, pilotId: string, hash: string, extra: object = {}) {
  return Ride.create({
    status: 'pilot_arrived', riderId, pilotId, serviceType: 'bike', quoteId: `q-pin-${seq++}`, distanceM: 1000, durationSec: 100,
    fareTotalPaise: 5000, fare: { totalPaise: 5000 }, cityId: (await City.findOne())!._id, arrivedAt: new Date(),
    pickup: { location: { type: 'Point', coordinates: [PICKUP.lng, PICKUP.lat] } },
    drop: { location: { type: 'Point', coordinates: [DROP.lng, DROP.lat] } },
    startOtpHash: hash, startOtpHint: '4821', ...extra,
  } as never);
}

const start = (token: string, rideId: string, otp: string) =>
  call(token, 'POST', `/pilot/rides/${rideId}/start`, { otp, idempotencyKey: `st-pin-${seq++}-key` });

describe('ride PIN generation', () => {
  it('is a random 4-digit code, independent per rider, never the phone tail', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const code = generateRideCode('+919876543210');
      expect(code).toMatch(/^[1-9]\d{3}$/);
      expect(code).not.toBe('3210');
      seen.add(code);
    }
    expect(seen.size).toBeGreaterThan(100); // not a static / derived value
  });
});

describe('ride PIN hashing (HMAC, bound to the rider)', () => {
  it('is keyed, rider-bound, and still accepts legacy SHA-256 hashes', () => {
    const a = hashRidePin('rider-a', '4821');
    expect(a).toMatch(/^v2:[0-9a-f]{64}$/);
    expect(a).not.toBe(`v2:${createHash('sha256').update('4821').digest('hex')}`);
    expect(hashRidePin('rider-b', '4821')).not.toBe(a);
    expect(verifyRidePin('rider-a', '4821', a)).toBe(true);
    expect(verifyRidePin('rider-a', '4822', a)).toBe(false);
    expect(verifyRidePin('rider-b', '4821', a)).toBe(false);
    const legacy = createHash('sha256').update('4821').digest('hex');
    expect(verifyRidePin('rider-a', '4821', legacy)).toBe(true);
    expect(verifyRidePin('rider-a', '0000', legacy)).toBe(false);
    expect(verifyRidePin('rider-a', '4821', 'x')).toBe(false);
    expect(verifyRidePin('rider-a', '4821', undefined)).toBe(false);
  });
});

describe('POST /pilot/rides/:id/start PIN attempts', () => {
  it('locks after 5 wrong tries with 429 PIN_ATTEMPTS_EXCEEDED, even for the right PIN', async () => {
    const rider = await newRider();
    const pilot = await newPilot();
    const ride = await arrivedRide(rider.id, pilot.id, hashRidePin(rider.id, '4821'));
    const id = String(ride._id);
    for (let i = 1; i <= MAX_START_PIN_ATTEMPTS; i++) {
      const bad = await start(pilot.token, id, '1111');
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error.code).toBe('OTP_INVALID');
    }
    for (const otp of ['1111', '4821']) {
      const locked = await start(pilot.token, id, otp);
      expect(locked.statusCode).toBe(429);
      expect(locked.json().error.code).toBe('PIN_ATTEMPTS_EXCEEDED');
    }
    expect((await Ride.findById(id).lean())?.status).toBe('pilot_arrived');
  });

  it('parallel guesses cannot exceed the cap', async () => {
    const rider = await newRider();
    const pilot = await newPilot();
    const ride = await arrivedRide(rider.id, pilot.id, hashRidePin(rider.id, '4821'));
    const results = await Promise.all(Array.from({ length: 20 }, () => start(pilot.token, String(ride._id), '2222')));
    expect(results.filter((r) => r.statusCode === 400)).toHaveLength(MAX_START_PIN_ATTEMPTS);
    expect(results.filter((r) => r.statusCode === 429)).toHaveLength(20 - MAX_START_PIN_ATTEMPTS);
  });

  it('the right PIN starts the ride, and a few earlier typos do not lock it', async () => {
    const rider = await newRider();
    const pilot = await newPilot();
    const ride = await arrivedRide(rider.id, pilot.id, hashRidePin(rider.id, '4821'));
    for (let i = 0; i < MAX_START_PIN_ATTEMPTS - 1; i++) expect((await start(pilot.token, String(ride._id), '1111')).statusCode).toBe(400);
    const good = await start(pilot.token, String(ride._id), '4821');
    expect(good.statusCode).toBe(200);
    expect(good.json().data.status).toBe('in_progress');
  });

  it('a ride booked before the HMAC change (legacy SHA-256, no attempts field) still starts', async () => {
    const rider = await newRider();
    const pilot = await newPilot();
    const ride = await arrivedRide(rider.id, pilot.id, createHash('sha256').update('4821').digest('hex'));
    await Ride.collection.updateOne({ _id: ride._id }, { $unset: { startOtpAttempts: '' } });
    expect((await start(pilot.token, String(ride._id), '0000')).statusCode).toBe(400);
    expect((await start(pilot.token, String(ride._id), '4821')).statusCode).toBe(200);
  });
});

describe('POST /rider/ride-pin/regenerate', () => {
  it('needs a rider token', async () => {
    const pilot = await newPilot();
    expect((await app.inject({ method: 'POST', url: '/api/v1/rider/ride-pin/regenerate' })).statusCode).toBe(401);
    expect((await call(pilot.token, 'POST', '/rider/ride-pin/regenerate')).statusCode).toBe(403);
  });

  it('rotates the rider PIN to a different 4-digit code', async () => {
    const rider = await newRider({ ridePin: '4821' });
    const res = await call(rider.token, 'POST', '/rider/ride-pin/regenerate');
    expect(res.statusCode).toBe(200);
    const pin = res.json().data.ridePin as string;
    expect(pin).toMatch(/^\d{4}$/);
    expect(pin).not.toBe('4821');
    expect(decryptRidePin((await Rider.findById(rider.id).lean())?.ridePin)).toBe(pin);
    expect(res.json().data.rideUpdated).toBe(false);
  });

  it('re-keys a ride that has not started: old PIN dies, attempts reset, a locked ride can start again', async () => {
    const rider = await newRider({ ridePin: '4821' });
    const pilot = await newPilot();
    const ride = await arrivedRide(rider.id, pilot.id, hashRidePin(rider.id, '4821'), { startOtpAttempts: MAX_START_PIN_ATTEMPTS });
    const id = String(ride._id);
    expect((await start(pilot.token, id, '4821')).statusCode).toBe(429); // locked

    const res = await call(rider.token, 'POST', '/rider/ride-pin/regenerate');
    expect(res.json().data.rideUpdated).toBe(true);
    const pin = res.json().data.ridePin as string;
    expect(pin).not.toBe('4821');

    expect((await start(pilot.token, id, '4821')).statusCode).toBe(400); // the leaked PIN no longer works
    expect((await start(pilot.token, id, pin)).statusCode).toBe(200);
  });

  it("cannot touch another rider's ride", async () => {
    const owner = await newRider({ ridePin: '4821' });
    const other = await newRider({ ridePin: '5932' });
    const pilot = await newPilot();
    const ride = await arrivedRide(owner.id, pilot.id, hashRidePin(owner.id, '4821'));
    await call(other.token, 'POST', '/rider/ride-pin/regenerate');
    expect((await start(pilot.token, String(ride._id), '4821')).statusCode).toBe(200);
  });

  it('every rotation yields a new PIN', async () => {
    const rider = await newRider();
    let prev = '';
    for (let i = 0; i < 5; i++) {
      const pin = (await call(rider.token, 'POST', '/rider/ride-pin/regenerate')).json().data.ridePin as string;
      expect(pin).not.toBe(prev);
      prev = pin;
    }
  });
});

describe('rider PIN encrypted at rest', () => {
  const rawPin = async (id: string) => (await Rider.collection.findOne({ _id: new Types.ObjectId(id) }))?.ridePin as string;

  it('regenerate and first-use write an AES-GCM envelope, never the plaintext PIN', async () => {
    const rider = await newRider();
    const pin = (await call(rider.token, 'POST', '/rider/ride-pin/regenerate')).json().data.ridePin as string;
    const stored = await rawPin(rider.id);
    expect(stored).toMatch(/^v1\./);
    expect(stored).not.toContain(pin);
    expect(decryptRidePin(stored)).toBe(pin);
    expect((await call(rider.token, 'GET', '/rider/ride-pin')).json().data.ridePin).toBe(pin);

    const fresh = await newRider();
    const first = (await call(fresh.token, 'GET', '/rider/ride-pin')).json().data.ridePin as string;
    expect(first).toMatch(/^\d{4}$/);
    expect(await rawPin(fresh.id)).toMatch(/^v1\./);
  });

  it('a legacy plaintext PIN is still read, then replaced by ciphertext on regenerate', async () => {
    const rider = await newRider({ ridePin: '4821' });
    expect((await call(rider.token, 'GET', '/rider/ride-pin')).json().data.ridePin).toBe('4821');
    await call(rider.token, 'POST', '/rider/ride-pin/regenerate');
    expect(await rawPin(rider.id)).toMatch(/^v1\./);
  });

  it('booking with a stored ciphertext PIN yields the same decrypted PIN the rider sees', async () => {
    const rider = await newRider();
    const pin = (await call(rider.token, 'GET', '/rider/ride-pin')).json().data.ridePin as string;
    expect(await getOrCreateUserRidePin({ _id: rider.id, ridePin: await rawPin(rider.id) })).toBe(pin);
  });

  it('needs a rider token', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/v1/rider/ride-pin' })).statusCode).toBe(401);
  });
});

describe('regenerate unblocks a PIN_ATTEMPTS_EXCEEDED ride in every pre-start status', () => {
  for (const status of ['searching', 'pilot_assigned', 'pilot_arriving', 'pilot_arrived']) {
    it(status, async () => {
      const rider = await newRider({ ridePin: '4821' });
      const pilot = await newPilot();
      const ride = await arrivedRide(rider.id, pilot.id, hashRidePin(rider.id, '4821'), { status, startOtpAttempts: MAX_START_PIN_ATTEMPTS });
      const pin = (await call(rider.token, 'POST', '/rider/ride-pin/regenerate')).json().data.ridePin as string;
      const after = await Ride.findById(ride._id).lean();
      expect(after?.startOtpAttempts).toBe(0);
      expect(verifyRidePin(rider.id, pin, after?.startOtpHash)).toBe(true);
    });
  }
});

describe('the start PIN never reaches a pilot', () => {
  it('book -> accept: rider sees startOtp; pilot views, offers, active and list carry no PIN', async () => {
    const city = await City.findOne();
    await FareRule.findOneAndUpdate(
      { cityId: city!._id, serviceType: 'bike' },
      {
        cityId: city!._id, serviceType: 'bike', version: 1, baseFarePaise: 5000, perKmPaise: 0, perMinutePaise: 0,
        minimumFarePaise: 5000, nightMultiplier: 1, surgeMultiplier: 1, waitingPerMinutePaise: 0,
        cancellationFeePaise: 2000, platformFeePaise: 0,
      },
      { upsert: true },
    );
    const rider = await newRider();
    const pilot = await newPilot();
    const est = await call(rider.token, 'POST', '/rides/estimate', { serviceType: 'bike', pickup: PICKUP, drop: DROP, cityId: String(city!._id) });
    const b = await call(rider.token, 'POST', '/rides', { quoteId: est.json().data.quoteId, idempotencyKey: `book-pin-${seq++}`, paymentMethod: 'cash' });
    expect(b.statusCode).toBe(200);
    const rideId = b.json().data.id as string;
    const pin = b.json().data.startOtp as string;
    expect(pin).toMatch(/^\d{4}$/);
    expect((await Ride.findById(rideId).lean())?.startOtpHash).toMatch(/^v2:/);

    const offers = await call(pilot.token, 'GET', '/pilot/rides/offers');
    expect((await call(pilot.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: `acc-pin-${seq++}-key` })).statusCode).toBe(200);
    await call(pilot.token, 'POST', `/pilot/rides/${rideId}/arrived`, { lat: PICKUP.lat, lng: PICKUP.lng });

    const surfaces = [
      offers,
      await call(pilot.token, 'GET', `/pilot/rides/${rideId}`),
      await call(pilot.token, 'GET', '/pilot/rides/active'),
      await call(pilot.token, 'GET', '/pilot/rides'),
    ];
    for (const res of surfaces) {
      expect(res.body).not.toContain(pin);
      expect(res.body).not.toMatch(/startOtp|"otp"/);
    }
    const riderView = await call(rider.token, 'GET', `/rides/${rideId}`);
    expect(riderView.json().data.startOtp).toBe(pin);
  });
});
