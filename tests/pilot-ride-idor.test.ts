import { Types } from 'mongoose';
import { describe, expect, it } from 'vitest';
import { Pilot } from '../src/modules/auth/model.js';
import { Ride } from '../src/modules/rides/model.js';
import { SosAlert } from '../src/modules/sos/model.js';
import { adminToken, api } from './security/util.js';
import { setupTestApp } from './helpers.js';
import { call, newPilot, newRider, seedRideDoc } from './flow.js';

setupTestApp();

const oid = (s: string) => new Types.ObjectId(s);

async function searchingRide(riderId: string, batch: string[], extra: object = {}) {
  return seedRideDoc({
    status: 'searching', riderId: oid(riderId), paymentStatus: 'unpaid',
    currentBatchPilotIds: batch.map(oid), offeredPilotIds: batch.map(oid), acceptDeadlineAt: new Date(Date.now() + 30_000), ...extra,
  });
}

describe('GET /pilot/rides/:id only for the assigned pilot or an unexpired open offer', () => {
  it('open offer: visible to the offered pilot, hidden from anyone else', async () => {
    const rider = await newRider();
    const a = await newPilot({}, false);
    const b = await newPilot({}, false);
    const ride = await searchingRide(rider.id, [a.id]);
    expect((await call(a.token, 'GET', `/pilot/rides/${ride._id}`)).statusCode).toBe(200);
    expect((await call(b.token, 'GET', `/pilot/rides/${ride._id}`)).statusCode).toBe(403);
  });

  it('expired offer, skipped pilot and a ride taken by another pilot are all denied', async () => {
    // One live ride per rider (DB-enforced), so each case gets its own rider.
    const a = await newPilot({}, false);
    const c = await newPilot({}, false);
    const expired = await searchingRide((await newRider()).id, [a.id], { acceptDeadlineAt: new Date(Date.now() - 1000) });
    expect((await call(a.token, 'GET', `/pilot/rides/${expired._id}`)).statusCode).toBe(403);

    const skipped = await searchingRide((await newRider()).id, [a.id], { skippedPilotIds: [oid(a.id)] });
    expect((await call(a.token, 'GET', `/pilot/rides/${skipped._id}`)).statusCode).toBe(403);

    // Offered to A, but C accepted: A (still in offeredPilotIds) loses access at once.
    const taken = await seedRideDoc({
      status: 'pilot_arriving', riderId: oid((await newRider()).id), pilotId: oid(c.id), paymentStatus: 'unpaid',
      currentBatchPilotIds: [], offeredPilotIds: [oid(a.id), oid(c.id)],
    });
    expect((await call(a.token, 'GET', `/pilot/rides/${taken._id}`)).statusCode).toBe(403);
    expect((await call(c.token, 'GET', `/pilot/rides/${taken._id}`)).statusCode).toBe(200);
  });

  it('after a pilot cancels and the ride is re-offered, the old pilot is locked out', async () => {
    const rider = await newRider();
    const a = await newPilot({}, false);
    const ride = await seedRideDoc({
      status: 'searching', riderId: oid(rider.id), paymentStatus: 'unpaid', pilotId: null, offeredPilotIds: [oid(a.id)],
      skippedPilotIds: [oid(a.id)], currentBatchPilotIds: [], acceptDeadlineAt: null,
    });
    expect((await call(a.token, 'GET', `/pilot/rides/${ride._id}`)).statusCode).toBe(403);
  });
});

describe('rider-facing ride JSON carries no money internals', () => {
  it('rider: no commission / pilotNet / platformRevenue / configVersion / actorId; pilot keeps its own; admin sees all', async () => {
    const rider = await newRider();
    const pilot = await newPilot({}, false);
    const ride = await seedRideDoc({
      riderId: oid(rider.id), pilotId: oid(pilot.id), commissionPaise: 1500, pilotNetPaise: 8500, platformRevenuePaise: 1500,
      timeline: [{ at: new Date(), to: 'completed', actor: 'pilot', actorId: pilot.id }],
    });
    const id = String(ride._id);

    const rv = await call(rider.token, 'GET', `/rides/${id}`);
    expect(rv.statusCode).toBe(200);
    for (const bad of ['commissionPaise', 'pilotNetPaise', 'platformRevenuePaise', 'configVersion', 'actorId']) {
      expect(rv.body, bad).not.toContain(bad);
    }
    expect(rv.json().data.fare.totalPaise).toBe(10000); // the rider's own fare lines stay

    const hist = await call(rider.token, 'GET', '/rides');
    for (const bad of ['commissionPaise', 'pilotNetPaise', 'platformRevenuePaise', 'configVersion', 'actorId']) {
      expect(hist.body, bad).not.toContain(bad);
    }

    const pv = await call(pilot.token, 'GET', `/pilot/rides/${id}`);
    expect(pv.json().data).toMatchObject({ commissionPaise: 1500, pilotNetPaise: 8500 });
    expect(pv.body).not.toContain('platformRevenuePaise');

    const admin = await adminToken();
    const av = await api('GET', `/admin/rides/${id}`, { token: admin });
    expect(av.body.data).toMatchObject({ commissionPaise: 1500, pilotNetPaise: 8500, platformRevenuePaise: 1500 });
    expect(av.raw).toContain('actorId');
  });

  it('book / active-ride responses for the rider are clean too', async () => {
    const rider = await newRider();
    const ride = await seedRideDoc({ status: 'searching', riderId: oid(rider.id), paymentStatus: 'unpaid', commissionPaise: 1, pilotNetPaise: 2 });
    void ride;
    const active = await call(rider.token, 'GET', '/rides/active');
    expect(active.statusCode).toBe(200);
    expect(active.body).not.toContain('commissionPaise');
    expect(active.body).not.toContain('pilotNetPaise');
  });
});

describe('SOS never leaks the pilot phone for a non-active ride', () => {
  async function pilotWithPhone() {
    const pilot = await newPilot({ name: 'Ravi Pilot' }, false);
    const phone = (await Pilot.findById(pilot.id))!.phone;
    return { pilot, phone };
  }

  it('completed ride: rider response has pilotPhone null, admin record keeps it', async () => {
    const rider = await newRider();
    const { pilot, phone } = await pilotWithPhone();
    const ride = await seedRideDoc({ riderId: oid(rider.id), pilotId: oid(pilot.id), status: 'completed' });
    const res = await call(rider.token, 'POST', '/sos/trigger', { rideId: String(ride._id), lat: 17.9, lng: 79.5 });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().data.pilotPhone).toBeNull();
    expect(res.body).not.toContain(phone!.replace('+', ''));
    expect(res.json().data.pilotName).toBe('Ravi Pilot'); // identity for ops stays, only the number is withheld

    // a repeat trigger (reuses the alert) and a location ping are rider-facing too
    const again = await call(rider.token, 'POST', '/sos/trigger', { rideId: String(ride._id), lat: 17.91, lng: 79.51 });
    expect(again.json().data.pilotPhone).toBeNull();
    const ping = await call(rider.token, 'PATCH', `/sos/${res.json().data.id}/location`, { lat: 17.92, lng: 79.52 });
    expect(ping.json().data.pilotPhone).toBeNull();

    const admin = await adminToken();
    const rec = await api('GET', `/admin/sos/${res.json().data.id}`, { token: admin });
    expect(rec.body.data.pilotPhone).toBe(phone);
    expect((await SosAlert.findById(res.json().data.id))!.pilotPhone).toBe(phone);
  });

  it('active pickup-phase ride: the rider still sees the pilot number', async () => {
    const rider = await newRider();
    const { pilot, phone } = await pilotWithPhone();
    const ride = await seedRideDoc({ riderId: oid(rider.id), pilotId: oid(pilot.id), status: 'pilot_arriving', paymentStatus: 'unpaid' });
    const res = await call(rider.token, 'POST', '/sos/trigger', { rideId: String(ride._id), lat: 17.9, lng: 79.5 });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.pilotPhone).toBe(phone);
    await Ride.updateOne({ _id: ride._id }, { $set: { status: 'in_progress' } });
    const ping = await call(rider.token, 'PATCH', `/sos/${res.json().data.id}/location`, { lat: 17.92, lng: 79.52 });
    expect(ping.json().data.pilotPhone).toBeNull(); // pickup is over: the number is withheld from now on
  });
});
