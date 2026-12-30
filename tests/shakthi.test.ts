import { Types } from 'mongoose';
import { describe, expect, it } from 'vitest';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';
import { AdminAuditLog, City, FareRule } from '../src/modules/app/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { Ride } from '../src/modules/rides/model.js';
import { SafetyAlert } from '../src/modules/sos/model.js';
import { findCandidates } from '../src/modules/dispatch/candidates.js';
import { isShakthiDaytime, shakthiPilotAllowed } from '../src/modules/dispatch/shakthi.js';

setupTestApp();

const PICKUP = { lat: 17.9689, lng: 79.5941 };

// Tokens are minted directly: the OTP endpoint is rate-limited to 10 per minute.
async function login(phone: string, role: 'customer' | 'pilot') {
  const doc = role === 'customer' ? await Rider.create({ ...DONE_PROFILE, phone }) : await Pilot.create({ phone });
  const userId = String(doc._id);
  return { token: app.jwt.sign({ sub: userId, typ: role === 'customer' ? 'access' : 'pilot' }), userId };
}
const auth = (t: string) => ({ authorization: `Bearer ${t}` });

async function adminAuth() {
  const r = await app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' } });
  return auth(r.json().data.accessToken as string);
}

async function onlinePilot(phone: string, gender: 'female' | 'male', extra: Record<string, unknown> = {}) {
  const p = await login(phone, 'pilot');
  await Pilot.updateOne(
    { _id: p.userId },
    {
      $set: {
        kycStatus: 'approved', vehicleType: 'bike', vehicleNumber: 'TS09AB1234', gender, declaredGender: gender,
        shakthiOnlyMode: gender === 'female', ...extra,
      },
    },
  );
  const res = await app.inject({
    method: 'POST', url: '/api/v1/pilot/online', headers: auth(p.token),
    payload: { online: true, lat: PICKUP.lat, lng: PICKUP.lng },
  });
  expect(res.statusCode, res.body).toBe(200);
  return p;
}

async function setup(opts: { riderGender?: 'female' | 'male'; shakthiEnabled?: boolean } = {}) {
  const city = (await City.findOne())!;
  await City.updateOne({ _id: city._id }, { $set: { shakthiEnabled: opts.shakthiEnabled !== false } });
  for (const serviceType of ['bike', 'auto']) {
    await FareRule.findOneAndUpdate(
      { cityId: city._id, serviceType } as never,
      {
        cityId: city._id, serviceType, version: 1, baseFarePaise: 2000, perKmPaise: 800, perMinutePaise: 100,
        minimumFarePaise: 3000, nightMultiplier: 1, surgeMultiplier: 1, waitingPerMinutePaise: 0,
        cancellationFeePaise: 2000, platformFeePaise: 500,
      },
      { upsert: true },
    );
  }
  const rider = await login('9100000001', 'customer');
  await Rider.updateOne({ _id: rider.userId }, { $set: { gender: opts.riderGender ?? 'female', name: 'Test Rider' } });
  return { city, rider };
}

const estimate = (token: string, cityId: string, payload: object = {}) =>
  app.inject({
    method: 'POST', url: '/api/v1/rides/estimate', headers: auth(token),
    payload: {
      serviceType: 'bike', cityId, pickup: { ...PICKUP, name: 'Habsiguda' }, drop: { lat: 17.99, lng: 79.61, name: 'Hanamkonda' },
      ...payload,
    },
  });

async function bookShakthi(s: Awaited<ReturnType<typeof setup>>, key: string) {
  const est = await estimate(s.rider.token, String(s.city._id), { shakthiRequested: true });
  expect(est.statusCode, est.body).toBe(200);
  const book = await app.inject({
    method: 'POST', url: '/api/v1/rides', headers: auth(s.rider.token),
    payload: { quoteId: est.json().data.quoteId, idempotencyKey: key, paymentMethod: 'cash' },
  });
  expect(book.statusCode, book.body).toBe(200);
  return book.json().data.id as string;
}

const accept = (token: string, rideId: string, key: string) =>
  app.inject({ method: 'POST', url: `/api/v1/pilot/rides/${rideId}/accept`, headers: auth(token), payload: { idempotencyKey: key } });

describe('Prila Shakthi: booking gate', () => {
  it('a male rider asking for Shakthi gets 403 (estimate)', async () => {
    const s = await setup({ riderGender: 'male' });
    const res = await estimate(s.rider.token, String(s.city._id), { shakthiRequested: true });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('SHAKTHI_INELIGIBLE');
  });

  it('403 when the city has Shakthi off, or the rider is blocked', async () => {
    const off = await setup({ shakthiEnabled: false });
    expect((await estimate(off.rider.token, String(off.city._id), { shakthiRequested: true })).statusCode).toBe(403);
    await City.updateOne({ _id: off.city._id }, { $set: { shakthiEnabled: true } });
    await Rider.updateOne({ _id: off.rider.userId }, { $set: { shakthiBlocked: true } });
    expect((await estimate(off.rider.token, String(off.city._id), { shakthiRequested: true })).statusCode).toBe(403);
  });

  it('Shakthi costs exactly the same as the regular ride and availability is reported', async () => {
    const s = await setup();
    const regular = await estimate(s.rider.token, String(s.city._id));
    expect(regular.json().data.shakthiAvailability).toEqual({ bike: false, auto: false });
    await onlinePilot('9100000002', 'female');
    const withPilot = await estimate(s.rider.token, String(s.city._id));
    expect(withPilot.json().data.shakthiAvailability).toEqual({ bike: true, auto: false });
    const shakthi = await estimate(s.rider.token, String(s.city._id), { shakthiRequested: true });
    expect(shakthi.json().data.fare.totalPaise).toBe(regular.json().data.fare.totalPaise);
  });

  it('a male rider never sees shakthiAvailability', async () => {
    const s = await setup({ riderGender: 'male' });
    expect((await estimate(s.rider.token, String(s.city._id))).json().data.shakthiAvailability).toBeUndefined();
  });
});

describe('Prila Shakthi: dispatch filter', () => {
  it('a Shakthi ride matches only female pilots; a male rider skips Shakthi-Only female pilots', async () => {
    await setup();
    const female = await onlinePilot('9100000003', 'female');
    const male = await onlinePilot('9100000004', 'male');
    const base = { pickupLat: PICKUP.lat, pickupLng: PICKUP.lng, serviceType: 'bike', excludePilotIds: [] as string[] };

    const shakthi = await findCandidates({ ...base, shakthiRequested: true, riderIsFemale: true });
    expect(shakthi.candidates.map((c) => c.pilotId)).toEqual([female.userId]);

    const regularMale = await findCandidates({ ...base, shakthiRequested: false, riderIsFemale: false });
    expect(regularMale.candidates.map((c) => c.pilotId)).toEqual([male.userId]);

    const regularFemale = await findCandidates({ ...base, shakthiRequested: false, riderIsFemale: true });
    expect(regularFemale.candidates.map((c) => c.pilotId).sort()).toEqual([female.userId, male.userId].sort());
  });

  it('a Shakthi-Only pilot may still take daytime parcels when she allowed it', () => {
    const pilot = { gender: 'female', shakthiOnlyMode: true, shakthiAllowDaytimeParcels: true };
    const noon = Date.parse('2026-12-05T06:30:00Z'); // 12:00 IST
    const night = Date.parse('2026-12-05T16:30:00Z'); // 22:00 IST
    expect(isShakthiDaytime(noon)).toBe(true);
    expect(isShakthiDaytime(night)).toBe(false);
    const ride = { shakthiRequested: false, riderIsFemale: false, serviceType: 'parcel' };
    expect(shakthiPilotAllowed(pilot, { ...ride, now: noon })).toBe(true);
    expect(shakthiPilotAllowed(pilot, { ...ride, now: night })).toBe(false);
    expect(shakthiPilotAllowed(pilot, { ...ride, serviceType: 'bike', now: noon })).toBe(false);
    expect(shakthiPilotAllowed({ ...pilot, safetyPaused: true }, { ...ride, riderIsFemale: true, now: noon })).toBe(false);
  });

  it('a safety-paused pilot cannot go online', async () => {
    await setup();
    const p = await login('9100000005', 'pilot');
    await Pilot.updateOne({ _id: p.userId }, { $set: { kycStatus: 'approved', vehicleType: 'bike', safetyPaused: true } });
    const res = await app.inject({ method: 'POST', url: '/api/v1/pilot/online', headers: auth(p.token), payload: { online: true, ...PICKUP } });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('SAFETY_PAUSED');
  });
});

describe('Prila Shakthi: rider reports a pilot mismatch', () => {
  it('is free, raises a high alert, pauses the pilot on the second rider\'s report; Admin unpause restores the pilot', async () => {
    const s = await setup();
    const pilot = await onlinePilot('9100000006', 'female');
    // Another rider already reported this pilot (one report alone never takes a pilot offline: launch-safety.test.ts).
    const { reportIdentityMismatch } = await import('../src/modules/shakthi/service.js');
    const other = await login('9100000014', 'customer');
    await reportIdentityMismatch(app, { rideId: String(new Types.ObjectId()), riderId: other.userId, pilotId: pilot.userId });
    expect((await Pilot.findById(pilot.userId))!.safetyPaused).toBeFalsy();
    const rideId = await bookShakthi(s, 'shakthi-mismatch-1');
    expect((await Ride.findById(rideId))!.shakthiRequested).toBe(true);
    const acc = await accept(pilot.token, rideId, 'accept-key-1');
    expect(acc.json().ok, acc.body).toBe(true);
    // Past the free grace window, a normal rider-side cancel would cost money: the mismatch must not.
    await Ride.updateOne({ _id: rideId }, { $set: { 'timeline.$[t].at': new Date(Date.now() - 10 * 60_000) } }, { arrayFilters: [{ 't.to': 'pilot_assigned' }] });

    const res = await app.inject({
      method: 'POST', url: `/api/v1/rides/${rideId}/cancel`, headers: auth(s.rider.token),
      payload: { reasonCode: 'PILOT_IDENTITY_MISMATCH' },
    });
    expect(res.statusCode, res.body).toBe(200);
    const ride = await Ride.findById(rideId);
    expect(ride!.status).toBe('cancelled_by_rider');
    expect(ride!.cancellationFeePaise).toBe(0);

    const paused = await Pilot.findById(pilot.userId);
    expect(paused!.safetyPaused).toBe(true);
    expect(paused!.online).toBe(false);
    const alert = await SafetyAlert.findOne({ type: 'SHAKTHI_PILOT_MISMATCH', rideId });
    expect(alert).toMatchObject({ severity: 'high', status: 'open' });
    expect(String(alert!.rideId)).toBe(rideId);
    expect(String(alert!.pilotId)).toBe(pilot.userId);
    expect(String(alert!.riderId)).toBe(s.rider.userId);

    // retry does not duplicate the alert
    await app.inject({ method: 'POST', url: `/api/v1/rides/${rideId}/cancel`, headers: auth(s.rider.token), payload: { reasonCode: 'PILOT_IDENTITY_MISMATCH' } });
    expect(await SafetyAlert.countDocuments({ type: 'SHAKTHI_PILOT_MISMATCH' })).toBe(2);

    const goOnline = () =>
      app.inject({ method: 'POST', url: '/api/v1/pilot/online', headers: auth(pilot.token), payload: { online: true, ...PICKUP } });
    expect((await goOnline()).statusCode).toBe(403);

    const list = await app.inject({ method: 'GET', url: '/api/v1/admin/safety-alerts', headers: await adminAuth() });
    expect(list.json().data.items[0]).toMatchObject({ type: 'SHAKTHI_PILOT_MISMATCH', severity: 'high' });

    const unpause = await app.inject({ method: 'POST', url: `/api/v1/admin/pilots/${pilot.userId}/unpause`, headers: await adminAuth() });
    expect(unpause.statusCode, unpause.body).toBe(200);
    expect((await Pilot.findById(pilot.userId))!.safetyPaused).toBe(false);
    expect((await SafetyAlert.findById(alert!._id))!.status).toBe('resolved');
    expect(await AdminAuditLog.countDocuments({ action: 'shakthi.pilot_unpause' })).toBe(1);
    expect((await goOnline()).statusCode).toBe(200);
  });

  it('is refused on a regular ride', async () => {
    const s = await setup();
    const pilot = await onlinePilot('9100000007', 'male');
    const est = await estimate(s.rider.token, String(s.city._id));
    const book = await app.inject({
      method: 'POST', url: '/api/v1/rides', headers: auth(s.rider.token),
      payload: { quoteId: est.json().data.quoteId, idempotencyKey: 'regular-mismatch-1', paymentMethod: 'cash' },
    });
    const rideId = book.json().data.id as string;
    await accept(pilot.token, rideId, 'accept-key-r1');
    const res = await app.inject({ method: 'POST', url: `/api/v1/rides/${rideId}/cancel`, headers: auth(s.rider.token), payload: { reasonCode: 'PILOT_IDENTITY_MISMATCH' } });
    expect(res.statusCode).toBe(400);
    expect((await Pilot.findById(pilot.userId))!.safetyPaused).toBeFalsy();
  });
});

describe('Prila Shakthi: pilot reports a male passenger', () => {
  it('is penalty-free and flags the rider at 2 strikes; Admin can clear or block', async () => {
    const s = await setup();
    const pilot = await onlinePilot('9100000008', 'female');
    const report = async (key: string) => {
      const rideId = await bookShakthi(s, key);
      expect((await accept(pilot.token, rideId, `acc-${key}`)).json().ok).toBe(true);
      const res = await app.inject({
        method: 'POST', url: `/api/v1/pilot/rides/${rideId}/cancel`, headers: auth(pilot.token),
        payload: { reasonCode: 'MALE_PASSENGER_ON_SHAKTHI' },
      });
      expect(res.statusCode, res.body).toBe(200);
      // clear the rider's active (re-searching) ride so the next booking is allowed
      await app.inject({ method: 'POST', url: `/api/v1/rides/${rideId}/cancel`, headers: auth(s.rider.token), payload: { reasonCode: 'PLAN_CHANGED' } });
    };

    await report('male-rep-1');
    let rider = await Rider.findById(s.rider.userId);
    expect(rider!.shakthiMismatchStrikes).toBe(1);
    expect(rider!.shakthiFlagged).toBeFalsy();
    expect((await Pilot.findById(pilot.userId))!.cancelCount).toBe(0);

    await report('male-rep-2');
    rider = await Rider.findById(s.rider.userId);
    expect(rider!.shakthiMismatchStrikes).toBe(2);
    expect(rider!.shakthiFlagged).toBe(true);
    const pilotDoc = await Pilot.findById(pilot.userId);
    expect(pilotDoc!.cancelCount).toBe(0);
    expect(pilotDoc!.cancellationFlags).toBe(0);
    expect(await SafetyAlert.countDocuments({ type: 'SHAKTHI_RIDER_FLAGGED', status: 'open' })).toBe(1);

    const adm = await adminAuth();
    const block = await app.inject({ method: 'POST', url: `/api/v1/admin/riders/${s.rider.userId}/shakthi/block`, headers: adm });
    expect(block.statusCode).toBe(200);
    expect((await Rider.findById(s.rider.userId))!.shakthiBlocked).toBe(true);
    expect((await estimate(s.rider.token, String(s.city._id), { shakthiRequested: true })).statusCode).toBe(403);
    expect(await SafetyAlert.countDocuments({ type: 'SHAKTHI_RIDER_FLAGGED', status: 'open' })).toBe(0);

    const clear = await app.inject({ method: 'POST', url: `/api/v1/admin/riders/${s.rider.userId}/shakthi/clear-flag`, headers: adm });
    expect(clear.statusCode).toBe(200);
    expect((await Rider.findById(s.rider.userId))!.shakthiFlagged).toBe(false);
    expect(await AdminAuditLog.countDocuments({ action: { $in: ['shakthi.rider_block', 'shakthi.rider_clear_flag'] } })).toBe(2);
  });

  it('a male pilot is never offered a Shakthi ride', async () => {
    const s = await setup();
    const male = await onlinePilot('9100000009', 'male');
    const rideId = await bookShakthi(s, 'male-pilot-1');
    const ride = await Ride.findById(rideId);
    expect(ride!.status).toBe('searching');
    expect((ride!.offeredPilotIds ?? []).map(String)).not.toContain(male.userId);
    expect((await accept(male.token, rideId, 'accept-key-mp')).json().ok).toBe(false);
  });
});

describe('Prila Shakthi: gender lock and preferences', () => {
  const profile = (gender: string) => ({
    citySlug: 'warangal', vehicleType: 'bike', name: 'Asha Pilot', dob: '1995-01-01', gender,
  });
  const putProfile = (token: string, gender: string) =>
    app.inject({ method: 'PUT', url: '/api/v1/pilot/onboarding/profile', headers: auth(token), payload: profile(gender) });

  it('a pilot cannot change gender once KYC is submitted or approved (403)', async () => {
    await setup();
    const p = await login('9100000010', 'pilot');
    expect((await putProfile(p.token, 'female')).statusCode).toBe(200);
    expect((await putProfile(p.token, 'male')).statusCode).toBe(200); // still editable before submit
    for (const kycStatus of ['pending', 'approved']) {
      await Pilot.updateOne({ _id: p.userId }, { $set: { kycStatus } });
      const res = await putProfile(p.token, 'female');
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('GENDER_LOCKED');
    }
    expect((await Pilot.findById(p.userId))!.declaredGender).toBe('male');
  });

  it('approval stores the declared gender and turns Shakthi-Only Mode on for women', async () => {
    await setup();
    const p = await login('9100000011', 'pilot');
    await putProfile(p.token, 'female');
    const { approve, requiredDocs } = await import('../src/modules/kyc/service.js');
    const kycDocs = (await requiredDocs('bike')).map((d) => ({ docId: d.id, key: `kyc/${p.userId}/${d.id}.jpg` }));
    await Pilot.updateOne({ _id: p.userId }, { $set: { kycStatus: 'pending', kycDocs } });
    await approve('ops@prila.local', p.userId); // ops did not touch the gender field
    const doc = await Pilot.findById(p.userId);
    expect(doc!.kycStatus).toBe('approved');
    expect(doc!.gender).toBe('female');
    expect(doc!.shakthiOnlyMode).toBe(true);
  });

  it('only verified women pilots can change Shakthi preferences', async () => {
    await setup();
    const male = await login('9100000012', 'pilot');
    await Pilot.updateOne({ _id: male.userId }, { $set: { kycStatus: 'approved', gender: 'male' } });
    const patch = (token: string, payload: object) =>
      app.inject({ method: 'PATCH', url: '/api/v1/pilot/shakthi-preferences', headers: auth(token), payload });
    expect((await patch(male.token, { shakthiOnlyMode: true })).statusCode).toBe(403);

    const woman = await login('9100000013', 'pilot');
    await Pilot.updateOne({ _id: woman.userId }, { $set: { kycStatus: 'approved', gender: 'female', shakthiOnlyMode: true } });
    const res = await patch(woman.token, { shakthiAllowDaytimeParcels: true });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data).toEqual({ shakthiOnlyMode: true, shakthiAllowDaytimeParcels: true });
    expect((await patch(woman.token, {})).statusCode).toBe(400);
  });
});
