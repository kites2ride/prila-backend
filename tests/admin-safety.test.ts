import { decryptRidePin } from '../src/modules/auth/ridePin.js';
import { describe, expect, it } from 'vitest';
import { AdminAuditLog, City, CommissionRule, FareRule, ServiceType, Zone } from '../src/modules/app/model.js';
import { Types } from 'mongoose';
import { Ride } from '../src/modules/rides/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';

setupTestApp();

let cached: { authorization: string } | undefined;
async function adminAuth() {
  if (cached) return cached;
  const r = await app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' } });
  cached = { authorization: `Bearer ${r.json().data.accessToken as string}` };
  return cached;
}
const admin = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url: `/api/v1${url}`, headers: await adminAuth(), payload });

describe('saves are compare-and-swap', () => {
  it('config: a stale expectedVersion is a 409 and changes nothing', async () => {
    const cur = (await admin('GET', '/admin/config/support')).json().data;
    const value = cur.value;
    const ok = await admin('PATCH', '/admin/config/support', { value, expectedVersion: cur.version });
    expect(ok.statusCode).toBe(200);
    const stale = await admin('PATCH', '/admin/config/support', { value, expectedVersion: cur.version });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('VERSION_CONFLICT');
    expect((await admin('GET', '/admin/config/support')).json().data.version).toBe(cur.version + 1);
  });

  it('fares: stale version → 409; absurd amounts → 400', async () => {
    const city = (await City.findOne())!;
    const body = {
      cityId: String(city._id), serviceType: 'bike', baseFarePaise: 2000, perKmPaise: 800, perMinutePaise: 100,
      minimumFarePaise: 3000, nightMultiplier: 1.2, surgeMultiplier: 1, waitingPerMinutePaise: 100,
      cancellationFeePaise: 2000, platformFeePaise: 500,
    };
    const first = await admin('PUT', '/admin/fares', body);
    expect(first.statusCode).toBe(200);
    const v = first.json().data.version as number;
    expect((await admin('PUT', '/admin/fares', { ...body, baseFarePaise: 2100, expectedVersion: v })).statusCode).toBe(200);
    const stale = await admin('PUT', '/admin/fares', { ...body, baseFarePaise: 2200, expectedVersion: v });
    expect(stale.statusCode).toBe(409);
    expect((await admin('PUT', '/admin/fares', { ...body, baseFarePaise: 8_000_000 })).statusCode).toBe(400); // ₹80,000 base fare
    expect((await admin('PUT', '/admin/fares', { ...body, perKmPaise: 99_999 })).statusCode).toBe(400);
  });

  it('cities: stale version → 409, bad centre → 400, taken slug → 409', async () => {
    const city = (await City.findOne())!;
    const list = (await admin('GET', '/admin/cities')).json().data.items as Array<{ id: string; version: number }>;
    const v = list.find((c) => c.id === String(city._id))!.version;
    const body = { name: 'Warangal', slug: 'warangal', enabled: true, center: { lat: 17.9689, lng: 79.5941 }, services: ['bike', 'auto'] };
    expect((await admin('PATCH', `/admin/cities/${city._id}`, { ...body, expectedVersion: v })).statusCode).toBe(200);
    expect((await admin('PATCH', `/admin/cities/${city._id}`, { ...body, expectedVersion: v })).statusCode).toBe(409);
    expect((await admin('POST', '/admin/cities', { ...body, slug: 'badcentre', center: { lat: 100, lng: 79 } })).statusCode).toBe(400);
    const dup = await admin('POST', '/admin/cities', { ...body, name: 'Another' });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe('CITY_SLUG_TAKEN');
  });

  it('cities: a stale pricing save cannot switch a disabled city back on; the response carries the next version', async () => {
    const city = (await City.findOne())!;
    const list = (await admin('GET', '/admin/cities')).json().data.items as Array<{ id: string; version: number; pricing: object }>;
    const { version, pricing } = list.find((c) => c.id === String(city._id))!;
    const body = { name: 'Warangal', slug: 'warangal', center: { lat: 17.9689, lng: 79.5941 }, services: ['bike', 'auto'] };
    const off = await admin('PATCH', `/admin/cities/${city._id}`, { ...body, enabled: false, expectedVersion: version });
    expect(off.json().data.version).toBe(version + 1);
    const stale = await admin('PATCH', `/admin/cities/${city._id}`, { ...body, enabled: true, pricing, expectedVersion: version });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('VERSION_CONFLICT');
    expect((await City.findById(city._id).lean())!.enabled).toBe(false);
    const next = await admin('PATCH', `/admin/cities/${city._id}`, { ...body, enabled: false, pricing, expectedVersion: off.json().data.version });
    expect(next.statusCode).toBe(200); // a second save with the returned version does not conflict with itself
  });

  it('service icon must be https', async () => {
    expect((await admin('PATCH', '/admin/services/bike', { iconUrl: 'http://x.test/a.png' })).statusCode).toBe(400);
    expect((await admin('PATCH', '/admin/services/bike', { iconUrl: 'javascript:alert(1)' })).statusCode).toBe(400);
    expect((await admin('PATCH', '/admin/services/bike', { iconUrl: 'https://cdn.prila.test/bike.png' })).statusCode).toBe(200);
  });
});

describe('zones: the last service zone is protected', () => {
  it('refuses to disable or block the only active service zone', async () => {
    const city = (await City.findOne())!;
    const ring = [[79.55, 17.93], [79.65, 17.93], [79.65, 18.03], [79.55, 18.03]];
    const made = await admin('POST', '/admin/zones', {
      cityId: String(city._id), name: 'Core', type: 'service', enabled: true, services: [], district: '', coordinates: [ring],
    });
    expect(made.statusCode).toBe(200);
    const { id, version } = made.json().data as { id: string; version: number };
    const off = await admin('PATCH', `/admin/zones/${id}`, {
      cityId: String(city._id), name: 'Core', type: 'service', enabled: false, services: [], district: '', coordinates: [ring], expectedVersion: version,
    });
    expect(off.statusCode).toBe(409);
    expect(off.json().error.code).toBe('LAST_SERVICE_ZONE');
    const second = await admin('POST', '/admin/zones', {
      cityId: String(city._id), name: 'Other', type: 'service', enabled: true, services: [], district: '',
      coordinates: [[[79.7, 17.93], [79.8, 17.93], [79.8, 18.03], [79.7, 18.03]]],
    });
    expect(second.statusCode).toBe(200);
    const now = await admin('PATCH', `/admin/zones/${id}`, {
      cityId: String(city._id), name: 'Core', type: 'service', enabled: false, services: [], district: '', coordinates: [ring], expectedVersion: version,
    });
    expect(now.statusCode).toBe(200); // fine once another service zone exists
  });
});

describe('estimates are protected', () => {
  const PICKUP = { lat: 17.9689, lng: 79.5941 };
  const DROP = { lat: 17.97, lng: 79.6 };
  async function rider() {
    const r = await Rider.create({ ...DONE_PROFILE, phone: `97${String(Date.now()).slice(-8)}`, name: 'Est' });
    return app.jwt.sign({ sub: String(r._id), typ: 'access' });
  }
  const estimate = (token: string, serviceType = 'bike') =>
    app.inject({
      method: 'POST', url: '/api/v1/rides/estimate', headers: { authorization: `Bearer ${token}` },
      payload: { serviceType, pickup: PICKUP, drop: DROP },
    });

  it('a disabled service cannot be priced', async () => {
    const t = await rider();
    await ServiceType.updateOne({ type: 'auto' }, { $set: { enabled: false } });
    const res = await estimate(t, 'auto');
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('SERVICE_UNAVAILABLE');
    await ServiceType.updateOne({ type: 'auto' }, { $set: { enabled: true } });
  });

  it('one rider cannot hammer the estimate endpoint', async () => {
    const t = await rider();
    const codes: number[] = [];
    for (let i = 0; i < 22; i++) codes.push((await estimate(t)).statusCode);
    expect(codes.slice(0, 20)).not.toContain(429); // handled normally until the limit
    expect(codes.slice(20)).toEqual([429, 429]);
  });
});

describe('pilot KYC edits are atomic', () => {
  const FUTURE = `${new Date().getUTCFullYear() + 3}-06-30`;
  const put = (token: string, url: string, payload: object) =>
    app.inject({ method: 'PUT', url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload });
  const PROFILE = { language: 'en', citySlug: 'warangal', vehicleType: 'auto', name: 'Ravi Kumar', dob: '1999-04-12', gender: 'male' };

  async function pilot() {
    const p = await Pilot.create({ phone: `96${String(Date.now()).slice(-8)}`, status: 'active' });
    return { id: String(p._id), token: app.jwt.sign({ sub: String(p._id), typ: 'pilot' }) };
  }

  it('parallel uploads of different documents both survive', async () => {
    const p = await pilot();
    await put(p.token, '/pilot/onboarding/profile', PROFILE);
    const [a, b, c] = await Promise.all([
      put(p.token, '/pilot/kyc/documents/selfie', { key: `kyc/${p.id}/selfie-1.jpg` }),
      put(p.token, '/pilot/kyc/documents/vehicle_photo', { key: `kyc/${p.id}/veh-1.jpg` }),
      put(p.token, '/pilot/kyc/documents/permit', { key: `kyc/${p.id}/permit-1.jpg`, meta: { expiry: FUTURE } }),
    ]);
    expect([a.statusCode, b.statusCode, c.statusCode]).toEqual([200, 200, 200]);
    const ids = ((await Pilot.findById(p.id).lean())!.kycDocs ?? []).map((d) => d.docId).sort();
    expect(ids).toEqual(['permit', 'selfie', 'vehicle_photo']);
  });

  it('switching vehicle before submit drops documents the new vehicle does not use', async () => {
    const p = await pilot();
    await put(p.token, '/pilot/onboarding/profile', PROFILE); // auto
    await put(p.token, '/pilot/kyc/documents/selfie', { key: `kyc/${p.id}/selfie-2.jpg` });
    await put(p.token, '/pilot/kyc/documents/permit', { key: `kyc/${p.id}/permit-2.jpg`, meta: { expiry: FUTURE } });
    const res = await put(p.token, '/pilot/onboarding/profile', { ...PROFILE, vehicleType: 'bike' });
    expect(res.statusCode).toBe(200);
    const ids = ((await Pilot.findById(p.id).lean())!.kycDocs ?? []).map((d) => d.docId);
    expect(ids).toEqual(['selfie']); // the commercial permit is not part of a bike checklist
  });

  it('nothing changes once the application is submitted', async () => {
    const p = await pilot();
    await put(p.token, '/pilot/onboarding/profile', PROFILE);
    await Pilot.updateOne({ _id: p.id }, { $set: { kycStatus: 'pending' } });
    const doc = await put(p.token, '/pilot/kyc/documents/selfie', { key: `kyc/${p.id}/selfie-3.jpg` });
    expect(doc.statusCode).toBe(409);
    expect(doc.json().error.code).toBe('KYC_PENDING');
    const prof = await put(p.token, '/pilot/onboarding/profile', { ...PROFILE, vehicleType: 'bike' });
    expect(prof.statusCode).toBe(409);
    expect((await Pilot.findById(p.id).lean())?.vehicleType).toBe('auto');
  });
});

describe('zones: delete', () => {
  const ring = (x: number) => [[x, 17.93], [x + 0.1, 17.93], [x + 0.1, 18.03], [x, 18.03]];
  const make = async (name: string, x: number, type = 'service') => {
    const city = (await City.findOne())!;
    const r = await admin('POST', '/admin/zones', { cityId: String(city._id), name, type, enabled: true, services: [], district: '', coordinates: [ring(x)] });
    return r.json().data as { id: string; version: number };
  };

  it('refuses to delete the last active service zone, allows it once another exists', async () => {
    const a = await make('A', 79.55);
    const blocked = await admin('DELETE', `/admin/zones/${a.id}`);
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('LAST_SERVICE_ZONE');
    await make('B', 79.7);
    expect((await admin('DELETE', `/admin/zones/${a.id}`)).statusCode).toBe(200);
    expect((await admin('GET', '/admin/zones')).json().data.items.map((z: { name: string }) => z.name)).toEqual(['B']);
  });

  it('a stale version is a 409 and deletes nothing; a blocked zone can always go', async () => {
    await make('Keep', 79.55);
    const b = await make('Blk', 79.7, 'blocked');
    expect((await admin('DELETE', `/admin/zones/${b.id}?expectedVersion=${b.version + 5}`)).statusCode).toBe(409);
    expect((await admin('DELETE', `/admin/zones/${b.id}?expectedVersion=${b.version}`)).statusCode).toBe(200);
    expect((await admin('DELETE', `/admin/zones/${b.id}`)).statusCode).toBe(404);
  });
});

describe('cities: delete', () => {
  const ring = [[79.55, 17.93], [79.65, 17.93], [79.65, 18.03], [79.55, 18.03]];
  const newCity = async (slug: string) => {
    const r = await admin('POST', '/admin/cities', { name: slug, slug, enabled: true, center: { lat: 17.9, lng: 79.5 }, services: ['bike'] });
    return r.json().data.id as string;
  };

  const zone = (cityId: string, over: object = {}) =>
    admin('POST', '/admin/zones', { cityId, name: 'Z', type: 'service', enabled: true, services: [], district: '', coordinates: [ring], ...over });
  const otherCityZone = async () => zone(String((await City.findOne({ slug: 'warangal' }))!._id), { name: 'Other' });

  it('refuses to delete the city with the last active service zones, and deletes nothing', async () => {
    const id = await newCity('lasttown');
    expect((await zone(id)).statusCode).toBe(200);
    expect((await zone(id, { name: 'Z2' })).statusCode).toBe(200);
    // Neither a switched-off nor a blocked zone elsewhere keeps the service area on.
    const elsewhere = String((await City.findOne({ slug: 'warangal' }))!._id);
    await zone(elsewhere, { name: 'Off', enabled: false });
    await zone(elsewhere, { name: 'Blk', type: 'blocked' });
    const [fares, commissions] = [await FareRule.countDocuments({ cityId: id }), await CommissionRule.countDocuments({})];
    expect(fares).toBeGreaterThan(0);

    const refused = await admin('DELETE', `/admin/cities/${id}`);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe('LAST_SERVICE_ZONE');
    expect(await City.exists({ _id: id })).toBeTruthy();
    expect(await Zone.countDocuments({ cityId: id })).toBe(2);
    expect(await FareRule.countDocuments({ cityId: id })).toBe(fares);
    expect(await CommissionRule.countDocuments({})).toBe(commissions);
    expect(await AdminAuditLog.exists({ action: 'city.delete' })).toBeNull();

    await otherCityZone();
    expect((await admin('DELETE', `/admin/cities/${id}`)).statusCode).toBe(200);
  });

  it('a city without an active service zone can go, also when no zone exists anywhere', async () => {
    const bare = await newCity('baretown');
    expect(await Zone.countDocuments({})).toBe(0);
    expect((await admin('DELETE', `/admin/cities/${bare}`)).statusCode).toBe(200);
    const off = await newCity('offtown');
    await zone(off, { enabled: false });
    await zone(off, { name: 'Blk', type: 'blocked' });
    expect((await admin('DELETE', `/admin/cities/${off}`)).statusCode).toBe(200);
  });

  it('0 rides and 0 pilots: removes the city, its zones and rules; audit-logged', async () => {
    const id = await newCity('emptytown');
    await admin('POST', '/admin/zones', { cityId: id, name: 'Z', type: 'service', enabled: true, services: [], district: '', coordinates: [ring] });
    await otherCityZone(); // the last active service zone cannot go (own test below)
    const res = await admin('DELETE', `/admin/cities/${id}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.deleted).toBe(true);
    expect(await City.exists({ _id: id })).toBeNull();
    expect(await Zone.countDocuments({ cityId: id })).toBe(0);
    expect(await AdminAuditLog.exists({ action: 'city.delete' })).toBeTruthy();
    expect((await admin('DELETE', `/admin/cities/${id}`)).statusCode).toBe(404);
  });

  it('a city with a pilot or ride is a 409 and stays', async () => {
    const id = await newCity('busytown');
    await Pilot.create({ phone: '+919000000077', cityId: id });
    const res = await admin('DELETE', `/admin/cities/${id}`);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toContain('Disable it instead');
    expect(await City.exists({ _id: id })).toBeTruthy();
    const id2 = await newCity('ridetown');
    await Ride.collection.insertOne({ cityId: new Types.ObjectId(id2), status: 'completed' });
    expect((await admin('DELETE', `/admin/cities/${id2}`)).statusCode).toBe(409);
  });

  it('pilot sign-up lists only enabled cities that have an active service zone', async () => {
    const id = await newCity('zonelesstown');
    const pilot = await Pilot.create({ phone: '+919000000078' });
    const token = app.jwt.sign({ sub: String(pilot._id), typ: 'pilot' });
    const slugs = async () =>
      ((await app.inject({ method: 'GET', url: '/api/v1/pilot/onboarding/cities', headers: { authorization: `Bearer ${token}` } })).json().data.items as Array<{ slug: string }>).map((c) => c.slug);
    expect(await slugs()).not.toContain('zonelesstown');
    await admin('POST', '/admin/zones', { cityId: id, name: 'Z', type: 'service', enabled: true, services: [], district: '', coordinates: [ring] });
    expect(await slugs()).toContain('zonelesstown');
  });
});

describe('ops: reset a rider ride PIN', () => {
  it('admin route resets and audits; the old customer route is gone', async () => {
    const rider = await Rider.create({ ...DONE_PROFILE, phone: '+919000000055', ridePin: '4821' });
    const res = await admin('POST', `/admin/riders/${rider._id}/reset-ride-pin`);
    expect(res.statusCode).toBe(200);
    const after = (await Rider.findById(rider._id).lean())!;
    const pin = decryptRidePin(after.ridePin);
    expect(pin).toMatch(/^\d{4}$/);
    expect(pin).not.toBe('4821');
    expect(await AdminAuditLog.exists({ action: 'rider.ride_pin_reset' })).toBeTruthy();
    expect((await admin('POST', '/admin/riders/000000000000000000000000/reset-ride-pin')).statusCode).toBe(404);
    const token = app.jwt.sign({ sub: String(rider._id), typ: 'access' });
    const old = await app.inject({ method: 'POST', url: '/api/v1/rider/ride-pin/reset', headers: { authorization: `Bearer ${token}` } });
    expect(old.statusCode).toBe(404);
  });
});

describe('zones: cross-city overlap warning', () => {
  it('lists the other city and zone when service zones overlap; none when apart', async () => {
    const mk = async (slug: string) => (await admin('POST', '/admin/cities', { name: slug, slug, enabled: true, center: { lat: 17.9, lng: 79.5 }, services: ['bike'] })).json().data.id as string;
    const sq = (x: number) => [[x, 17.93], [x + 0.1, 17.93], [x + 0.1, 18.03], [x, 18.03]];
    const a = await mk('overlap-a');
    const b = await mk('overlap-b');
    await admin('POST', '/admin/zones', { cityId: a, name: 'A zone', type: 'service', enabled: true, services: [], district: '', coordinates: [sq(80.1)] });
    await admin('POST', '/admin/zones', { cityId: b, name: 'B zone', type: 'service', enabled: true, services: [], district: '', coordinates: [sq(80.15)] });
    const items = (await admin('GET', `/admin/zones?cityId=${a}`)).json().data.items as Array<{ overlaps: Array<{ cityName: string; zoneName: string }> }>;
    expect(items[0]!.overlaps).toEqual([expect.objectContaining({ cityName: 'overlap-b', zoneName: 'B zone' })]);
    const c = await mk('overlap-c');
    await admin('POST', '/admin/zones', { cityId: c, name: 'C zone', type: 'service', enabled: true, services: [], district: '', coordinates: [sq(81.5)] });
    expect(((await admin('GET', `/admin/zones?cityId=${c}`)).json().data.items as Array<{ overlaps: unknown[] }>)[0]!.overlaps).toEqual([]);
  });
});
