import { describe, expect, it } from 'vitest';
import { City, FareRule } from '../src/modules/app/model.js';
import { Pilot, RefreshToken } from '../src/modules/auth/model.js';
import { PayoutRequest, PilotWallet } from '../src/modules/ledger/model.js';
import { DeviceToken } from '../src/modules/push/model.js';
import { Ride, RideQuote } from '../src/modules/rides/model.js';
import { locationStore } from '../src/modules/dispatch/locationStore.js';
import { opaqueNearbyId, toPublicNearby } from '../src/modules/dispatch/nearby.js';
import { app, setupTestApp } from './helpers.js';
import { call, DROP, newPilot, newRider, PICKUP, seedRideDoc, setFare } from './flow.js';

setupTestApp();

const API = '/api/v1';

describe('estimate: pricing city is resolved on the server', () => {
  async function cheapCity() {
    const cheap = await City.create({
      name: 'Cheapville', slug: 'cheapville', enabled: true,
      center: { type: 'Point', coordinates: [72.87, 19.07] }, // ~600 km away from the pickup
      services: ['bike'],
    });
    await FareRule.create({
      cityId: cheap._id, serviceType: 'bike', version: 1, baseFarePaise: 100, perKmPaise: 0, perMinutePaise: 0,
      minimumFarePaise: 100, nightMultiplier: 1, surgeMultiplier: 1, waitingPerMinutePaise: 0,
      cancellationFeePaise: 0, platformFeePaise: 0,
    });
    return cheap;
  }

  it('ignores a spoofed cityId and prices with the pickup city', async () => {
    const warangal = await setFare();
    const cheap = await cheapCity();
    const rider = await newRider();
    const est = await call(rider.token, 'POST', '/rides/estimate', {
      serviceType: 'bike', pickup: PICKUP, drop: DROP, cityId: String(cheap._id),
    });
    expect(est.statusCode, est.body).toBe(200);
    const q = await RideQuote.findOne({ quoteId: est.json().data.quoteId }).lean();
    expect(String(q!.cityId)).toBe(String(warangal._id));
    expect((q!.fare as { totalPaise: number }).totalPaise).toBeGreaterThanOrEqual(10000);
  });

  it('works without a cityId', async () => {
    const warangal = await setFare();
    const rider = await newRider();
    const est = await call(rider.token, 'POST', '/rides/estimate', { serviceType: 'bike', pickup: PICKUP, drop: DROP });
    expect(est.statusCode, est.body).toBe(200);
    const q = await RideQuote.findOne({ quoteId: est.json().data.quoteId }).lean();
    expect(String(q!.cityId)).toBe(String(warangal._id));
  });

  it('rejects a non-hex cityId with 400 (not 500)', async () => {
    await setFare();
    const rider = await newRider();
    for (const cityId of ['warangal', 'zzzzzzzzzzzzzzzzzzzzzzzz', '123']) {
      const est = await call(rider.token, 'POST', '/rides/estimate', { serviceType: 'bike', pickup: PICKUP, drop: DROP, cityId });
      expect(est.statusCode, est.body).toBe(400);
    }
  });
});

describe('GET /pilots/nearby privacy', () => {
  it('returns opaque ids and rounded coordinates', async () => {
    for (const p of locationStore.listAll()) locationStore.remove(p.pilotId);
    const pilot = await newPilot();
    const s = locationStore.get(pilot.id)!;
    locationStore.upsert({ ...s, lat: PICKUP.lat + 0.000_123_4, lng: PICKUP.lng + 0.000_456_7, headingDeg: 97 });
    const a = await newRider();
    const b = await newRider();
    const get = (token: string) =>
      call(token, 'GET', `/pilots/nearby?lat=${PICKUP.lat}&lng=${PICKUP.lng}&serviceType=bike`);

    const r1 = await get(a.token);
    expect(r1.statusCode, r1.body).toBe(200);
    const pilots = r1.json().data.pilots as Array<{ id: string; lat: number; lng: number; heading: number }>;
    expect(pilots).toHaveLength(1);
    const p = pilots[0]!;
    expect(p.id).not.toBe(pilot.id);
    expect(r1.body).not.toContain(pilot.id);
    expect(p.id).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(p.lat).toBe(Math.round((PICKUP.lat + 0.000_123_4) * 1000) / 1000);
    expect(p.lng).toBe(Math.round((PICKUP.lng + 0.000_456_7) * 1000) / 1000);
    expect(p.heading % 15).toBe(0);

    // Stable for the same rider (marker animation), different for another rider.
    const r2 = await get(a.token);
    expect(r2.json().data.pilots[0].id).toBe(p.id);
    const rb = await get(b.token);
    expect(rb.json().data.pilots[0].id).not.toBe(p.id);
  });

  it('opaque id changes with the UTC day', () => {
    const day1 = Date.UTC(2026, 0, 1, 12);
    const day2 = Date.UTC(2026, 0, 2, 12);
    expect(opaqueNearbyId('p1', 'r1', day1)).toBe(opaqueNearbyId('p1', 'r1', day1 + 3600_000));
    expect(opaqueNearbyId('p1', 'r1', day1)).not.toBe(opaqueNearbyId('p1', 'r1', day2));
    const [out] = toPublicNearby([{ id: 'p1', lat: 17.123456, lng: 79.987654, heading: 359, vehicleType: 'bike' }], 'r1', day1);
    expect(out).toEqual({ id: opaqueNearbyId('p1', 'r1', day1), lat: 17.123, lng: 79.988, heading: 0, vehicleType: 'bike' });
  });
});

describe('DELETE /pilot/account', () => {
  // Own client IP per call: the route is rate limited to 5/min per IP and this suite makes more calls than that.
  let ip = 0;
  const del = (token?: string) =>
    app.inject({
      method: 'DELETE', url: `${API}/pilot/account`, remoteAddress: `10.9.0.${++ip}`,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });

  it('401 without a token, 403 with a rider token', async () => {
    expect((await del()).statusCode).toBe(401);
    const rider = await newRider();
    expect((await del(rider.token)).statusCode).toBe(403);
  });

  it('409 ACTIVE_RIDE while assigned to a ride, nothing changes', async () => {
    const pilot = await newPilot({}, false);
    await seedRideDoc({ status: 'pilot_assigned', pilotId: pilot.id, riderId: (await newRider()).id });
    const res = await del(pilot.token);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ ok: false, error: { code: 'ACTIVE_RIDE' } });
    const p = await Pilot.findById(pilot.id).lean();
    expect(p?.status).toBe('active');
    expect(p?.name).toBe('Pilot');
  });

  it('204: anonymises, goes offline, drops push tokens, revokes sessions, keeps history', async () => {
    const pilot = await newPilot(); // online at PICKUP
    expect(locationStore.get(pilot.id)).toBeTruthy();
    await Pilot.updateOne({ _id: pilot.id }, {
      $set: {
        devices: [{ platform: 'android', pushToken: 'ptok' }],
        payout: { method: 'upi', upiId: 'pilot@upi' }, upiId: 'pilot@upi', referralCode: 'PRLABCDE',
        dob: new Date('1995-01-01T00:00:00Z'),
      },
    });
    await DeviceToken.create({ userId: pilot.id, role: 'pilot', token: 'ptok', platform: 'android' });
    await RefreshToken.create({ userId: pilot.id, typ: 'pilot', jti: `j-${Date.now()}`, expiresAt: new Date(Date.now() + 86_400_000) });
    expect(await RefreshToken.countDocuments({ userId: pilot.id, revokedAt: { $exists: false } })).toBe(1);
    const done = await seedRideDoc({ status: 'completed', pilotId: pilot.id, riderId: (await newRider()).id });

    const res = await del(pilot.token);
    expect(res.statusCode, res.body).toBe(204);
    expect(res.body).toBe('');

    const p = await Pilot.findById(pilot.id).lean();
    expect(p).toMatchObject({ status: 'deleted', online: false, devices: [] });
    expect(p?.deletedAt).toBeInstanceOf(Date);
    expect(p?.phone).toBe(`deleted:${pilot.id}`);
    expect(p?.name).toBeUndefined();
    expect(p?.dob).toBeUndefined();
    expect(p?.payout?.method).toBeUndefined();
    expect(p?.upiId).toBeUndefined();
    expect(p?.referralCode).toBeUndefined();
    expect(locationStore.get(pilot.id)).toBeFalsy();
    expect(await DeviceToken.countDocuments({ userId: pilot.id })).toBe(0);
    expect(await RefreshToken.countDocuments({ userId: pilot.id, revokedAt: { $exists: false } })).toBe(0);
    expect(await Ride.countDocuments({ _id: done._id, pilotId: pilot.id })).toBe(1);

    // Old access token is dead; a second delete is rejected.
    expect((await call(pilot.token, 'GET', '/pilot/kyc')).statusCode).toBe(401);
    expect((await del(pilot.token)).statusCode).toBe(401);
  });

  it('409 OUTSTANDING_DUES while the pilot owes cash-ride dues, nothing changes', async () => {
    const pilot = await newPilot({}, false);
    await PilotWallet.create({ pilotId: pilot.id, duesPaise: 4500, disputedDuesPaise: 0 });
    const res = await del(pilot.token);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ ok: false, error: { code: 'OUTSTANDING_DUES' } });
    expect(res.json().error.message).toMatch(/settle/i);
    const p = await Pilot.findById(pilot.id).lean();
    expect(p?.status).toBe('active');
    expect(p?.name).toBe('Pilot');
    expect(p?.phone).not.toMatch(/^deleted:/);
    // Sessions still work: the pilot can go and settle.
    expect((await call(pilot.token, 'GET', '/pilot/kyc')).statusCode).toBe(200);
  });

  it('409 OUTSTANDING_DUES while commission is under dispute (disputed dues)', async () => {
    const pilot = await newPilot({}, false);
    await PilotWallet.create({ pilotId: pilot.id, duesPaise: 0, disputedDuesPaise: 1200 });
    const res = await del(pilot.token);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ ok: false, error: { code: 'OUTSTANDING_DUES' } });
    expect((await Pilot.findById(pilot.id).lean())?.status).toBe('active');
  });

  it('204 when the wallet exists with zero dues (and when there is no wallet at all)', async () => {
    const withWallet = await newPilot({}, false);
    await PilotWallet.create({ pilotId: withWallet.id, balancePaise: 2500, duesPaise: 0, disputedDuesPaise: 0 });
    expect((await del(withWallet.token)).statusCode).toBe(204);
    expect((await Pilot.findById(withWallet.id).lean())?.status).toBe('deleted');

    const noWallet = await newPilot({}, false);
    expect((await del(noWallet.token)).statusCode).toBe(204);
    expect((await Pilot.findById(noWallet.id).lean())?.status).toBe('deleted');
  });

  it('keeps the payout destination while a payout is still pending', async () => {
    const pilot = await newPilot({ payout: { method: 'upi', upiId: 'keep@upi' } }, false);
    await PayoutRequest.create({ pilotId: pilot.id, amountPaise: 5000, status: 'requested', method: 'upi', upiId: 'keep@upi' });
    expect((await del(pilot.token)).statusCode).toBe(204);
    const p = await Pilot.findById(pilot.id).lean();
    expect(p?.status).toBe('deleted');
    expect(p?.payout?.upiId).toBe('keep@upi');
  });
});

describe('pilot online flag for app restart', () => {
  it('GET /pilot/rides/active, /pilot/kyc and /pilot/profile report the server-side online state', async () => {
    const pilot = await newPilot();
    const kyc = await call(pilot.token, 'GET', '/pilot/kyc');
    expect(kyc.statusCode, kyc.body).toBe(200);
    expect(kyc.json().data.online).toBe(true);
    expect((await call(pilot.token, 'GET', '/pilot/profile')).json().data.online).toBe(true);
    const active = await call(pilot.token, 'GET', '/pilot/rides/active');
    expect(active.json().data).toEqual({ ride: null, online: true });

    expect((await call(pilot.token, 'POST', '/pilot/online', { online: false, lat: PICKUP.lat, lng: PICKUP.lng })).statusCode).toBe(200);
    expect((await call(pilot.token, 'GET', '/pilot/kyc')).json().data.online).toBe(false);
    expect((await call(pilot.token, 'GET', '/pilot/profile')).json().data.online).toBe(false);
    expect((await call(pilot.token, 'GET', '/pilot/rides/active')).json().data).toEqual({ ride: null, online: false });
  });
});
