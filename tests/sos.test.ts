import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { app, setupTestApp } from './helpers.js';
import { api, adminToken, login, seedRide } from './security/util.js';
import { Pilot } from '../src/modules/auth/model.js';
import { AdminAuditLog } from '../src/modules/app/model.js';
import { SosAlert } from '../src/modules/sos/model.js';

setupTestApp();

type Emit = { event: string; payload: any };
let emitted: Emit[] = [];
let prevIo: unknown;

beforeEach(() => {
  emitted = [];
  prevIo = (app as unknown as { io?: unknown }).io;
  (app as unknown as { io: unknown }).io = {
    of: (nsp: string) => ({
      to: (room: string) => ({ emit: (event: string, payload: unknown) => emitted.push({ event, payload: { nsp, room, __p: payload } }) }),
    }),
  };
});
afterEach(() => {
  (app as unknown as { io?: unknown }).io = prevIo;
});

const payloadOf = (e: Emit) => e.payload.__p;

async function rideWithPilot() {
  const r = await login('customer', '9800000101');
  const p = await login('pilot', '9800000102');
  await Pilot.updateOne({ _id: p.id }, { $set: { name: 'Ravi Pilot', vehicleNumber: 'TS09AB1234' } });
  const ride = await seedRide({ riderId: r.id, pilotId: p.id, status: 'in_progress' });
  return { r, p, ride, rideId: String(ride._id) };
}

describe('POST /sos/trigger', () => {
  it('requires a rider or pilot token', async () => {
    expect((await api('POST', '/sos/trigger', { body: { lat: 17.9, lng: 79.5 } })).status).toBe(401);
    const admin = await adminToken();
    expect((await api('POST', '/sos/trigger', { token: admin, body: { lat: 17.9, lng: 79.5 } })).status).toBe(403);
  });

  it('creates an OPEN alert enriched from the ride, builds mapsUrl and emits admin:sos_alert', async () => {
    const { r, p, rideId } = await rideWithPilot();
    const res = await api('POST', '/sos/trigger', { token: r.access, body: { rideId, lat: 17.9689, lng: 79.5941, accuracyMeters: 12.5 } });
    expect(res.status).toBe(201);
    expect(res.body.ok).toBe(true);
    const d = res.body.data;
    expect(d.id).toMatch(/^[a-f\d]{24}$/);
    expect(d.status).toBe('OPEN');
    expect(d.userRole).toBe('CUSTOMER');
    expect(d.userId).toBe(r.id);
    expect(d.userPhone).toBe('+919800000101');
    expect(d.rideId).toBe(rideId);
    expect(d.pilotId).toBe(p.id);
    expect(d.pilotName).toBe('Ravi Pilot');
    expect(d.pilotPhone).toBeNull(); // in_progress: past pickup, the rider-facing copy withholds the pilot's number
    expect(d.vehicleNumber).toBe('TS09AB1234');
    expect(d.mapsUrl).toBe('https://www.google.com/maps?q=17.9689,79.5941');
    expect(d.initialLocation).toMatchObject({ lat: 17.9689, lng: 79.5941, accuracyMeters: 12.5 });
    expect(d.initialLocation.capturedAt).toBeTruthy();
    expect(d.latestLocation.lat).toBe(17.9689);
    expect(d.locationHistory).toHaveLength(1);
    const ev = emitted.filter((e) => e.event === 'admin:sos_alert');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.payload.nsp).toBe('/admin');
    expect(payloadOf(ev[0]!).id).toBe(d.id);
    expect(payloadOf(ev[0]!).vehicleNumber).toBe('TS09AB1234');
  });

  it('works without a ride, and a pilot can raise one on their own ride', async () => {
    const r = await login('customer', '9800000103');
    const plain = await api('POST', '/sos/trigger', { token: r.access, body: { lat: 17.9, lng: 79.5 } });
    expect(plain.status).toBe(201);
    expect(plain.body.data.rideId).toBeNull();
    expect(plain.body.data.pilotId).toBeNull();

    const { p, rideId } = await rideWithPilot();
    const res = await api('POST', '/sos/trigger', { token: p.access, body: { rideId, lat: 17.9, lng: 79.5 } });
    expect(res.status).toBe(201);
    expect(res.body.data.userRole).toBe('PILOT');
    expect(res.body.data.userId).toBe(p.id);
    expect(res.body.data.pilotName).toBe('Ravi Pilot');
    expect(res.body.data.vehicleNumber).toBe('TS09AB1234');
  });

  it('rejects a ride that is not the caller\'s and bad coordinates', async () => {
    const { rideId } = await rideWithPilot();
    const other = await login('customer', '9800000104');
    expect((await api('POST', '/sos/trigger', { token: other.access, body: { rideId, lat: 1, lng: 1 } })).status).toBe(404);
    for (const body of [
      { lat: 91, lng: 0 }, { lat: -91, lng: 0 }, { lat: 0, lng: 181 }, { lat: 0, lng: -181 },
      { lng: 79 }, { lat: 17 }, { lat: '17', lng: 79 }, { lat: 17, lng: 79, rideId: 'nope' }, { lat: 17, lng: 79, accuracyMeters: -1 },
    ]) {
      const res = await api('POST', '/sos/trigger', { token: other.access, body });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('a double tap reuses the unresolved alert instead of creating a second one', async () => {
    const { r, rideId } = await rideWithPilot();
    const a = await api('POST', '/sos/trigger', { token: r.access, body: { rideId, lat: 17.9, lng: 79.5 } });
    const b = await api('POST', '/sos/trigger', { token: r.access, body: { rideId, lat: 17.91, lng: 79.51 } });
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body.data.id).toBe(a.body.data.id);
    expect(b.body.data.latestLocation.lat).toBe(17.91);
    expect(await SosAlert.countDocuments({})).toBe(1);
  });
});

describe('PATCH /sos/:id/location', () => {
  it('updates latestLocation + mapsUrl, appends history and emits admin:sos_location_update', async () => {
    const { r, rideId } = await rideWithPilot();
    const id = (await api('POST', '/sos/trigger', { token: r.access, body: { rideId, lat: 17.9, lng: 79.5 } })).body.data.id;
    emitted = [];
    const res = await api('PATCH', `/sos/${id}/location`, { token: r.access, body: { lat: 17.95, lng: 79.55, accuracyMeters: 8 } });
    expect(res.status).toBe(200);
    expect(res.body.data.latestLocation).toMatchObject({ lat: 17.95, lng: 79.55, accuracyMeters: 8 });
    expect(res.body.data.initialLocation.lat).toBe(17.9);
    expect(res.body.data.mapsUrl).toBe('https://www.google.com/maps?q=17.95,79.55');
    expect(res.body.data.locationHistory).toHaveLength(2);
    const ev = emitted.filter((e) => e.event === 'admin:sos_location_update');
    expect(ev).toHaveLength(1);
    expect(Object.keys(payloadOf(ev[0]!)).sort()).toEqual(['id', 'latestLocation', 'mapsUrl', 'status']);
    expect(payloadOf(ev[0]!)).toMatchObject({ id, status: 'OPEN', mapsUrl: 'https://www.google.com/maps?q=17.95,79.55' });
  });

  it('caps locationHistory at the last 100 pings', async () => {
    const r = await login('customer', '9800000105');
    const id = (await api('POST', '/sos/trigger', { token: r.access, body: { lat: 10, lng: 20 } })).body.data.id;
    // 96 earlier pings (0.096° north by now), then real ones: a whole run would hit the 60 pings per minute limit.
    const old = Array.from({ length: 96 }, (_, i) => ({ lat: 10 + (i + 1) / 1000, lng: 20, timestamp: new Date() }));
    await SosAlert.updateOne({ _id: id }, { $push: { locationHistory: { $each: old } } });
    let last: any;
    for (let i = 97; i <= 104; i++) {
      last = await api('PATCH', `/sos/${id}/location`, { token: r.access, body: { lat: 10 + i / 1000, lng: 20 } });
      expect(last.status).toBe(200);
    }
    const doc = await SosAlert.findById(id).lean();
    expect(doc!.locationHistory).toHaveLength(100);
    expect(doc!.locationHistory[99]!.lat).toBeCloseTo(10.104);
    expect(doc!.locationHistory[0]!.lat).toBeCloseTo(10.005); // pings 0..4 dropped
    expect(last.body.data.locationHistory).toHaveLength(100);
    expect(doc!.initialLocation!.lat).toBe(10);
  }, 120_000);

  it('only the alert owner may ping it; unknown / malformed ids are 404; bad coordinates 400', async () => {
    const a = await login('customer', '9800000106');
    const b = await login('customer', '9800000107');
    const id = (await api('POST', '/sos/trigger', { token: a.access, body: { lat: 10, lng: 20 } })).body.data.id;
    expect((await api('PATCH', `/sos/${id}/location`, { token: b.access, body: { lat: 11, lng: 21 } })).status).toBe(404);
    expect((await api('PATCH', `/sos/${id}/location`, { body: { lat: 11, lng: 21 } })).status).toBe(401);
    expect((await api('PATCH', '/sos/64b0000000000000000000aa/location', { token: a.access, body: { lat: 11, lng: 21 } })).status).toBe(404);
    expect((await api('PATCH', '/sos/not-an-id/location', { token: a.access, body: { lat: 11, lng: 21 } })).status).toBe(400);
    expect((await api('PATCH', `/sos/${id}/location`, { token: a.access, body: { lat: 95, lng: 21 } })).status).toBe(400);
    expect((await SosAlert.findById(id).lean())!.locationHistory).toHaveLength(1);
  });

  it('a resolved alert no longer accepts pings (409)', async () => {
    const r = await login('customer', '9800000108');
    const id = (await api('POST', '/sos/trigger', { token: r.access, body: { lat: 10, lng: 20 } })).body.data.id;
    const admin = await adminToken();
    expect((await api('PATCH', `/admin/sos/${id}`, { token: admin, body: { status: 'RESOLVED' } })).status).toBe(200);
    const res = await api('PATCH', `/sos/${id}/location`, { token: r.access, body: { lat: 11, lng: 21 } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SOS_RESOLVED');
  });
});

describe('admin SOS', () => {
  it('requires an admin token', async () => {
    const r = await login('customer', '9800000109');
    expect((await api('GET', '/admin/sos')).status).toBe(401);
    expect((await api('GET', '/admin/sos', { token: r.access })).status).toBe(403);
    expect((await api('PATCH', '/admin/sos/64b0000000000000000000aa', { token: r.access, body: { status: 'RESOLVED' } })).status).toBe(403);
  });

  it('lists newest first, filters by status, and omits the ping trail from the list', async () => {
    const r1 = await login('customer', '9800000110');
    const r2 = await login('customer', '9800000111');
    const r3 = await login('customer', '9800000112');
    const a = (await api('POST', '/sos/trigger', { token: r1.access, body: { lat: 1, lng: 1 } })).body.data.id;
    const b = (await api('POST', '/sos/trigger', { token: r2.access, body: { lat: 2, lng: 2 } })).body.data.id;
    const c = (await api('POST', '/sos/trigger', { token: r3.access, body: { lat: 3, lng: 3 } })).body.data.id;
    // Distinct timestamps so "newest first" is deterministic.
    await SosAlert.updateOne({ _id: a }, { $set: { createdAt: new Date(Date.now() - 3000) } }, { timestamps: false });
    await SosAlert.updateOne({ _id: b }, { $set: { createdAt: new Date(Date.now() - 2000) } }, { timestamps: false });
    await SosAlert.updateOne({ _id: c }, { $set: { createdAt: new Date(Date.now() - 1000) } }, { timestamps: false });
    const admin = await adminToken();
    expect((await api('PATCH', `/admin/sos/${a}`, { token: admin, body: { status: 'ACKNOWLEDGED' } })).status).toBe(200);
    expect((await api('PATCH', `/admin/sos/${b}`, { token: admin, body: { status: 'RESOLVED', note: 'false alarm' } })).status).toBe(200);

    const all = await api('GET', '/admin/sos', { token: admin });
    expect(all.status).toBe(200);
    expect(all.body.data.items.map((i: any) => i.id)).toEqual([c, b, a]);
    expect(all.body.data.total).toBe(3);
    expect(all.body.data.items[0].locationHistory).toEqual([]);
    const open = await api('GET', '/admin/sos?status=OPEN', { token: admin });
    expect(open.body.data.items.map((i: any) => i.id)).toEqual([c]);
    const ack = await api('GET', '/admin/sos?status=ACKNOWLEDGED', { token: admin });
    expect(ack.body.data.items.map((i: any) => i.id)).toEqual([a]);
    const done = await api('GET', '/admin/sos?status=RESOLVED', { token: admin });
    expect(done.body.data.items.map((i: any) => i.id)).toEqual([b]);
    expect((await api('GET', '/admin/sos?status=bogus', { token: admin })).status).toBe(400);
    const one = await api('GET', `/admin/sos/${a}`, { token: admin });
    expect(one.body.data.locationHistory).toHaveLength(1);
  });

  it('acknowledge then resolve: stamps actor/time/note, audits, and enforces transitions', async () => {
    const r = await login('customer', '9800000113');
    const id = (await api('POST', '/sos/trigger', { token: r.access, body: { lat: 1, lng: 1 } })).body.data.id;
    const admin = await adminToken();

    const ack = await api('PATCH', `/admin/sos/${id}`, { token: admin, body: { status: 'ACKNOWLEDGED' } });
    expect(ack.status).toBe(200);
    expect(ack.body.data.status).toBe('ACKNOWLEDGED');
    expect(ack.body.data.resolvedAt).toBeNull();
    // acknowledging twice is an invalid transition
    const again = await api('PATCH', `/admin/sos/${id}`, { token: admin, body: { status: 'ACKNOWLEDGED' } });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('SOS_INVALID_TRANSITION');

    emitted = [];
    const done = await api('PATCH', `/admin/sos/${id}`, { token: admin, body: { status: 'RESOLVED', note: ' Spoke to rider, safe. ' } });
    expect(done.status).toBe(200);
    expect(done.body.data.status).toBe('RESOLVED');
    expect(done.body.data.resolvedBy).toBe('ops@prila.local');
    expect(done.body.data.resolvedAt).toBeTruthy();
    expect(done.body.data.notes).toBe('Spoke to rider, safe.');
    expect(emitted.some((e) => e.event === 'admin:sos_location_update' && payloadOf(e).status === 'RESOLVED')).toBe(true);

    // resolved is terminal
    expect((await api('PATCH', `/admin/sos/${id}`, { token: admin, body: { status: 'ACKNOWLEDGED' } })).status).toBe(409);
    expect((await api('PATCH', `/admin/sos/${id}`, { token: admin, body: { status: 'RESOLVED' } })).status).toBe(409);
    expect(await AdminAuditLog.countDocuments({ action: 'sos.acknowledge' })).toBe(1);
    expect(await AdminAuditLog.countDocuments({ action: 'sos.resolve' })).toBe(1);
  });

  it('404 for unknown or malformed ids, 400 for bad status', async () => {
    const admin = await adminToken();
    expect((await api('PATCH', '/admin/sos/64b0000000000000000000aa', { token: admin, body: { status: 'RESOLVED' } })).status).toBe(404);
    expect((await api('PATCH', '/admin/sos/zzz', { token: admin, body: { status: 'RESOLVED' } })).status).toBe(400);
    expect((await api('PATCH', '/admin/sos/64b0000000000000000000aa', { token: admin, body: { status: 'OPEN' } })).status).toBe(400);
    expect((await api('PATCH', '/admin/sos/64b0000000000000000000aa', { token: admin, body: {} })).status).toBe(400);
  });
});

describe('legacy compatibility', () => {
  it('POST /sos still works and shows up in the new admin list; legacy rows are normalised', async () => {
    const r = await login('customer', '9800000114');
    const res = await api('POST', '/sos', { token: r.access, body: { lat: 17.9, lng: 79.5, note: 'help' } });
    expect(res.status).toBe(200);
    expect(res.body.data.id).toMatch(/^[a-f\d]{24}$/);
    expect(res.body.data.status).toBe('OPEN');
    // A row written by the old code: lowercase status, flat lat/lng, no userId.
    const legacy = await SosAlert.collection.insertOne({ riderId: (await SosAlert.findById(res.body.data.id).lean())!.riderId, lat: 5, lng: 6, status: 'ack', createdAt: new Date(0), updatedAt: new Date(0) } as never);
    const admin = await adminToken();
    const list = await api('GET', '/admin/sos?status=ACKNOWLEDGED', { token: admin });
    expect(list.body.data.items).toHaveLength(1);
    const item = list.body.data.items[0];
    expect(item.id).toBe(String(legacy.insertedId));
    expect(item.status).toBe('ACKNOWLEDGED');
    expect(item.latestLocation).toMatchObject({ lat: 5, lng: 6 });
    expect(item.mapsUrl).toBe('https://www.google.com/maps?q=5,6');
    // the old lowercase filter the previous admin page sent still works
    const old = await api('GET', '/admin/sos?status=open', { token: admin });
    expect(old.body.data.items.map((i: any) => i.note)).toEqual(['help']);
    // legacy ack endpoint
    const open = old.body.data.items[0].id;
    const ack = await api('POST', `/admin/sos/${open}/ack`, { token: admin });
    expect(ack.status).toBe(200);
    expect(ack.body.data.status).toBe('ACKNOWLEDGED');
  });

  it('repeated POST /sos from the same rider reuses one open alert (no N alerts, one admin event / ops push)', async () => {
    const r = await login('customer', '9800000116');
    emitted = [];
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await api('POST', '/sos', { token: r.access, body: { lat: 17.9 + i / 100, lng: 79.5, note: 'help' } });
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('OPEN');
      ids.push(res.body.data.id);
    }
    // a call without a location reuses it too
    const bare = await api('POST', '/sos', { token: r.access, body: {} });
    expect(bare.status).toBe(200);
    ids.push(bare.body.data.id);
    expect(new Set(ids).size).toBe(1);
    expect(await SosAlert.countDocuments({ userId: r.id })).toBe(1);
    expect(emitted.filter((e) => e.event === 'admin:sos_alert')).toHaveLength(1);
    // the repeats were recorded as location pings on the same alert
    const doc = await SosAlert.findById(ids[0]).lean();
    expect(doc!.locationHistory).toHaveLength(4);
    expect(doc!.latestLocation!.lat).toBeCloseTo(17.93);

    // the newer endpoint dedupes onto the same open alert
    const trig = await api('POST', '/sos/trigger', { token: r.access, body: { lat: 17.95, lng: 79.5 } });
    expect(trig.status).toBe(200);
    expect(trig.body.data.id).toBe(ids[0]);

    // once ops resolve it, a new legacy SOS raises a fresh alert
    const admin = await adminToken();
    expect((await api('PATCH', `/admin/sos/${ids[0]}`, { token: admin, body: { status: 'RESOLVED' } })).status).toBe(200);
    const fresh = await api('POST', '/sos', { token: r.access, body: { lat: 17.9, lng: 79.5 } });
    expect(fresh.status).toBe(200);
    expect(fresh.body.data.id).not.toBe(ids[0]);
    expect(await SosAlert.countDocuments({ userId: r.id })).toBe(2);
  });

  it('POST /sos is rate limited like /sos/trigger (20/min per client)', async () => {
    const r = await login('customer', '9800000117');
    const ip = '10.250.0.17';
    for (let i = 0; i < 20; i++) {
      expect((await api('POST', '/sos', { token: r.access, ip, body: { lat: 17.9, lng: 79.5 } })).status).toBe(200);
    }
    expect((await api('POST', '/sos', { token: r.access, ip, body: { lat: 17.9, lng: 79.5 } })).status).toBe(429);
    expect(await SosAlert.countDocuments({ userId: r.id })).toBe(1);
  });

  it('POST /sos with a ride that is not yours is still refused', async () => {
    const { rideId } = await rideWithPilot();
    const other = await login('customer', '9800000115');
    expect((await api('POST', '/sos', { token: other.access, body: { rideId } })).status).toBe(404);
  });
});

describe('pilot access', () => {
  it('pilot triggers and pings with a pilot JWT: role, identity, vehicle and ride context are filled', async () => {
    const { p, r, rideId } = await rideWithPilot();
    const res = await api('POST', '/sos/trigger', { token: p.access, body: { rideId, lat: 17.9, lng: 79.5 } });
    expect(res.status).toBe(201);
    const d = res.body.data;
    expect(d).toMatchObject({
      userRole: 'PILOT', userId: p.id, userName: 'Ravi Pilot', userPhone: '+919800000102',
      pilotId: p.id, pilotName: 'Ravi Pilot', vehicleNumber: 'TS09AB1234', rideId, status: 'OPEN',
    });
    expect(d.riderId).toBe(r.id);
    const ping = await api('PATCH', `/sos/${d.id}/location`, { token: p.access, body: { lat: 17.91, lng: 79.51 } });
    expect(ping.status).toBe(200);
    expect(ping.body.data.latestLocation.lat).toBe(17.91);
    // the rider of the same ride cannot ping the pilot's alert
    expect((await api('PATCH', `/sos/${d.id}/location`, { token: r.access, body: { lat: 1, lng: 1 } })).status).toBe(404);
  });

  it('a pilot without a rideId gets their active ride attached; a ride that is not theirs is 404', async () => {
    const { p, rideId } = await rideWithPilot();
    const res = await api('POST', '/sos/trigger', { token: p.access, body: { lat: 17.9, lng: 79.5 } });
    expect(res.status).toBe(201);
    expect(res.body.data.rideId).toBe(rideId);
    expect(res.body.data.vehicleNumber).toBe('TS09AB1234');
    const other = await login('pilot', '9800000120');
    expect((await api('POST', '/sos/trigger', { token: other.access, body: { rideId, lat: 1, lng: 1 } })).status).toBe(404);
  });

  it('legacy POST /sos answers a pilot with a clear 403 SOS_TRIGGER_REQUIRED', async () => {
    const p = await login('pilot', '9800000121');
    const res = await api('POST', '/sos', { token: p.access, body: { lat: 1, lng: 1 } });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('SOS_TRIGGER_REQUIRED');
    expect(res.body.error.message).toContain('/sos/trigger');
    expect(await SosAlert.countDocuments({})).toBe(0);
  });
});

describe('emergencyContact', () => {
  it('is stored from the body (phone normalised, name trimmed) and shows in the response, admin list/detail and the socket payload', async () => {
    const r = await login('customer', '9800000130');
    emitted = [];
    const res = await api('POST', '/sos/trigger', {
      token: r.access,
      body: { lat: 17.9, lng: 79.5, emergencyContact: { name: '  Amma  ', phone: '98765 43210' } },
    });
    expect(res.status).toBe(201);
    expect(res.body.data.emergencyContact).toEqual({ name: 'Amma', phone: '+919876543210' });
    const ev = emitted.find((e) => e.event === 'admin:sos_alert')!;
    expect(payloadOf(ev).emergencyContact).toEqual({ name: 'Amma', phone: '+919876543210' });
    const admin = await adminToken();
    const list = await api('GET', '/admin/sos', { token: admin });
    expect(list.body.data.items[0].emergencyContact).toEqual({ name: 'Amma', phone: '+919876543210' });
    const one = await api('GET', `/admin/sos/${res.body.data.id}`, { token: admin });
    expect(one.body.data.emergencyContact).toEqual({ name: 'Amma', phone: '+919876543210' });
    const ping = await api('PATCH', `/sos/${res.body.data.id}/location`, { token: r.access, body: { lat: 1, lng: 1 } });
    expect(ping.body.data.emergencyContact.phone).toBe('+919876543210');
  });

  it('is null when none was sent (and there is no server-side saved contact to fall back on)', async () => {
    const r = await login('customer', '9800000131');
    const res = await api('POST', '/sos/trigger', { token: r.access, body: { lat: 17.9, lng: 79.5 } });
    expect(res.body.data.emergencyContact).toBeNull();
  });

  it('a name-less contact keeps name null', async () => {
    const r = await login('customer', '9800000132');
    const res = await api('POST', '/sos/trigger', { token: r.access, body: { lat: 1, lng: 1, emergencyContact: { phone: '9876543210' } } });
    expect(res.body.data.emergencyContact).toEqual({ name: null, phone: '+919876543210' });
  });

  it('an invalid contact is dropped and never blocks the SOS', async () => {
    const r = await login('customer', '9800000133');
    for (const emergencyContact of [{ name: 'X', phone: '12345' }, { name: 'X' }, 'nope', 42, null, { phone: 9876543210 }, { name: { a: 1 }, phone: '+449876543210' }, []]) {
      await SosAlert.deleteMany({});
      const res = await api('POST', '/sos/trigger', { token: r.access, body: { lat: 17.9, lng: 79.5, emergencyContact } });
      expect(res.status, JSON.stringify(emergencyContact)).toBe(201);
      expect(res.body.data.emergencyContact).toBeNull();
    }
    const legacy = await api('POST', '/sos', { token: r.access, body: { lat: 1, lng: 1, emergencyContact: { phone: 'bad' } } });
    expect(legacy.status).toBe(200);
  });

  it('legacy POST /sos stores it too', async () => {
    const r = await login('customer', '9800000134');
    const res = await api('POST', '/sos', { token: r.access, body: { lat: 1, lng: 1, emergencyContact: { name: 'Anna', phone: '+91 91234 56789' } } });
    expect(res.status).toBe(200);
    const doc = await SosAlert.findById(res.body.data.id).lean();
    expect(doc!.emergencyContact).toMatchObject({ name: 'Anna', phone: '+919123456789' });
    const one = await api('GET', `/admin/sos/${res.body.data.id}`, { token: await adminToken() });
    expect(one.body.data.emergencyContact).toEqual({ name: 'Anna', phone: '+919123456789' });
  });

  it('a duplicate trigger fills the contact on the reused alert only when it had none', async () => {
    const r = await login('customer', '9800000135');
    const a = await api('POST', '/sos/trigger', { token: r.access, body: { lat: 1, lng: 1 } });
    expect(a.body.data.emergencyContact).toBeNull();
    const b = await api('POST', '/sos/trigger', { token: r.access, body: { lat: 1, lng: 1, emergencyContact: { name: 'Amma', phone: '9876543210' } } });
    expect(b.status).toBe(200);
    expect(b.body.data.id).toBe(a.body.data.id);
    expect(b.body.data.emergencyContact).toEqual({ name: 'Amma', phone: '+919876543210' });
    const c = await api('POST', '/sos/trigger', { token: r.access, body: { lat: 1, lng: 1, emergencyContact: { name: 'Other', phone: '9123456789' } } });
    expect(c.body.data.emergencyContact).toEqual({ name: 'Amma', phone: '+919876543210' });
  });
});
