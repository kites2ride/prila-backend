import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../src/config/env.js';
import { City, Zone } from '../src/modules/app/model.js';
import { clearMapsCaches } from '../src/modules/maps/service.js';
import { app, setupTestApp } from './helpers.js';

setupTestApp();

const KEY = 'test-server-key-never-real';
type Reply = { status?: number; json: unknown };
let handler: (url: URL, init: RequestInit) => Reply;
let fetchSpy: ReturnType<typeof vi.spyOn>;
const calls: Array<{ url: URL; init: RequestInit }> = [];

beforeAll(() => {
  env().GOOGLE_MAPS_SERVER_KEY = KEY;
});
afterAll(() => {
  env().GOOGLE_MAPS_SERVER_KEY = '';
});
beforeEach(() => {
  clearMapsCaches();
  calls.length = 0;
  handler = () => ({ status: 500, json: {} });
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, init: init ?? {} });
    const r = handler(url, init ?? {});
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200 });
  });
});
afterEach(() => fetchSpy.mockRestore());

let cached: string | undefined;
async function adminHeaders() {
  if (!cached) {
    const r = await app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' } });
    cached = r.json().data.accessToken as string;
  }
  return { authorization: `Bearer ${cached}` };
}
const get = async (url: string) => app.inject({ method: 'GET', url: `/api/v1${url}`, headers: await adminHeaders() });

const NEKKONDA = { places: [{ displayName: { text: 'Nekkonda' }, formattedAddress: 'Nekkonda, Telangana', location: { latitude: 17.7958876, longitude: 79.8048114 } }] };

describe('admin place search runs on the server', () => {
  it('needs an admin token', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/maps/places?q=Nekkonda' });
    expect(res.statusCode).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it('returns name, address and coordinates, using the server key in a header and a field mask', async () => {
    handler = () => ({ json: NEKKONDA });
    const res = await get('/admin/maps/places?q=Nekkonda');
    expect(res.statusCode).toBe(200);
    expect(res.json().data.items).toEqual([{ name: 'Nekkonda', formattedAddress: 'Nekkonda, Telangana', lat: 17.7958876, lng: 79.8048114 }]);
    const sent = calls[0]!;
    expect(sent.url.pathname).toBe('/v1/places:searchText');
    const h = sent.init.headers as Record<string, string>;
    expect(h['X-Goog-Api-Key']).toBe(KEY);
    expect(h['X-Goog-FieldMask']).toContain('places.location');
    const body = JSON.parse(String(sent.init.body)) as { regionCode: string; maxResultCount: number };
    expect(body.regionCode).toBe('in');
    expect(body.maxResultCount).toBe(5);
  });

  it('is cached: the same search does not call Google twice', async () => {
    handler = () => ({ json: NEKKONDA });
    await get('/admin/maps/places?q=Nekkonda');
    await get('/admin/maps/places?q=nekkonda');
    expect(calls).toHaveLength(1);
  });

  it('falls back to the Geocoding API when Places (New) is not enabled, and still returns towns', async () => {
    handler = (url) =>
      url.pathname.includes('searchText')
        ? { status: 403, json: { error: { status: 'PERMISSION_DENIED', message: 'Places API (New) has not been used in project 1 before.' } } }
        : { json: { status: 'OK', results: [{ formatted_address: 'Nekkonda, Telangana, India', types: ['locality'], geometry: { location: { lat: 17.79, lng: 79.8 } }, address_components: [{ long_name: 'Nekkonda', types: ['locality'] }] }] } };
    const res = await get('/admin/maps/places?q=Nekkonda');
    expect(res.statusCode).toBe(200);
    expect(res.json().data.items[0]).toMatchObject({ name: 'Nekkonda', lat: 17.79, lng: 79.8 });
  });

  it('says what Google refused when both APIs fail (instead of a generic outage)', async () => {
    handler = () => ({ status: 403, json: { error: { status: 'PERMISSION_DENIED', message: 'API key not valid' } } });
    const res = await get('/admin/maps/places?q=Nekkonda');
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('MAPS_UPSTREAM');
    expect(res.json().error.message).toContain('PERMISSION_DENIED');
    expect(JSON.stringify(res.json())).not.toContain(KEY);
  });

  it('geocode resolves a plain town name, and 404s on a town Google cannot find', async () => {
    handler = () => ({ json: NEKKONDA });
    const ok = await get('/admin/maps/geocode?q=Nekkonda');
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toMatchObject({ lat: 17.7958876, lng: 79.8048114, formattedAddress: 'Nekkonda, Telangana' });
    handler = () => ({ json: {} });
    const none = await get('/admin/maps/geocode?q=Zzqxjkvw');
    expect(none.statusCode).toBe(404);
    expect(none.json().error.code).toBe('PLACE_NOT_FOUND');
  });

  it('a country-level answer to a typo is never treated as a town', async () => {
    handler = (url) =>
      url.pathname.includes('searchText')
        ? { status: 403, json: { error: { status: 'PERMISSION_DENIED' } } }
        : { json: { status: 'OK', results: [{ formatted_address: 'India', types: ['country', 'political'], geometry: { location: { lat: 20.59, lng: 78.96 } }, address_components: [] }] } };
    const res = await get('/admin/maps/geocode?q=Zzqxjkvw');
    expect(res.statusCode).toBe(404);
  });
});

describe('POST /admin/cities finds the town itself when no centre is sent', () => {
  const body = { name: 'Nekkonda', slug: 'nekkonda', enabled: true, services: ['bike', 'auto'] };
  const post = async (payload: object) =>
    app.inject({ method: 'POST', url: '/api/v1/admin/cities', headers: await adminHeaders(), payload });

  it('geocodes "<name>" on the server and answers with the centre it used', async () => {
    handler = () => ({ json: NEKKONDA });
    const res = await post(body);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.center).toEqual({ lat: 17.7958876, lng: 79.8048114 });
    const city = await City.findOne({ slug: 'nekkonda' }).lean();
    expect(city?.center?.coordinates).toEqual([79.8048114, 17.7958876]);
  });

  it('400s (and creates nothing) when the town cannot be found', async () => {
    handler = () => ({ json: {} });
    const res = await post({ ...body, name: 'Zzqxjkvw', slug: 'zzqxjkvw' });
    expect(res.statusCode).toBe(400);
    expect(await City.countDocuments({ slug: 'zzqxjkvw' })).toBe(0);
  });

  it('a centre that is sent is used as is, with no Google call', async () => {
    const res = await post({ ...body, name: 'Pinned', slug: 'pinned', center: { lat: 18.2, lng: 79.4 } });
    expect(res.statusCode).toBe(200);
    expect(calls).toHaveLength(0);
    expect(res.json().data.center).toEqual({ lat: 18.2, lng: 79.4 });
  });

  const makePinned = async () => {
    const res = await post({ ...body, name: 'Pinned', slug: 'pinned', center: { lat: 18.2, lng: 79.4 } });
    return (await City.findById(res.json().data.id))!;
  };

  it('editing a city without a centre keeps its current centre', async () => {
    const city = await makePinned();
    const res = await app.inject({
      method: 'PATCH', url: `/api/v1/admin/cities/${city._id}`, headers: await adminHeaders(),
      payload: { ...body, name: 'Pinned', slug: 'pinned' },
    });
    expect(res.statusCode).toBe(200);
    expect(calls).toHaveLength(0);
    expect((await City.findById(city._id).lean())?.center?.coordinates).toEqual([79.4, 18.2]);
  });

  it('a hand-edited starter polygon is stored exactly as sent', async () => {
    const city = await makePinned();
    const ring = [[79.39, 18.19], [79.43, 18.19], [79.45, 18.21], [79.41, 18.23], [79.38, 18.21]];
    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/zones', headers: await adminHeaders(),
      payload: { cityId: String(city._id), name: 'Pinned core', type: 'service', enabled: true, services: [], district: '', coordinates: [ring] },
    });
    expect(res.statusCode).toBe(200);
    const saved = (await Zone.findById(res.json().data.id).lean())!;
    const stored = saved.polygon!.coordinates[0] as unknown as number[][];
    // The server closes (and orients) the ring, so compare the corner SET: exactly the 5 corners sent, nothing added or moved.
    expect(stored).toHaveLength(6);
    expect(new Set(stored.map((p) => p.join(',')))).toEqual(new Set(ring.map((p) => p.join(','))));
  });
});
