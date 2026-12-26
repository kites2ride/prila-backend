import { describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { activePromo, promoKey } from '../src/modules/app/service.js';
import { City } from '../src/modules/app/model.js';
import { app, setupTestApp } from './helpers.js';
import { newRider, seedRideDoc } from './flow.js';

setupTestApp();

const NOW = Date.parse('2026-12-26T06:30:00Z'); // 12:00 IST
const base = { enabled: true, title: 'Ride offer', campaignId: 'dec-26', frequency: 'once' };

async function adminToken() {
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    payload: { email: 'ops@prila.local', password: 'adminpass' },
  });
  return login.json().data.accessToken as string;
}

async function setPromo(customer: Record<string, unknown>) {
  const res = await app.inject({
    method: 'PATCH',
    url: '/api/v1/admin/config/home_promo',
    headers: { authorization: `Bearer ${await adminToken()}` },
    payload: { value: { customer, pilot: { enabled: false } } },
  });
  expect(res.statusCode).toBe(200);
}

let buildSeq = 100; // distinct build per call: no shared-cache surprises between steps
async function bootPromo(token?: string) {
  const res = await app.inject({
    method: 'GET',
    url: `/api/v1/app/bootstrap?app=customer&platform=android&build=${buildSeq++}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  expect(res.statusCode).toBe(200);
  return res.json().data.promo as Record<string, unknown>;
}

describe('home promo: activePromo gate', () => {
  it('all users: live promo is returned with a stable key and without schedule/city internals', async () => {
    const p = await activePromo({ ...base, audience: 'all', startsAt: '2026-12-01T00:00:00+05:30' }, undefined, {}, NOW);
    expect(p).toMatchObject({ enabled: true, title: 'Ride offer', audience: 'all' });
    expect(p).not.toHaveProperty('startsAt');
    expect((p as { key: string }).key).toMatch(/^[0-9a-f]{16}$/);
  });

  it('disabled, not started, ended and wrong-city promos are inactive', async () => {
    expect(await activePromo({ ...base, enabled: false }, undefined, {}, NOW)).toEqual({ enabled: false });
    expect(await activePromo(undefined, undefined, {}, NOW)).toEqual({ enabled: false });
    expect(await activePromo({ ...base, startsAt: '2026-12-27T00:00:00+05:30' }, undefined, {}, NOW)).toEqual({ enabled: false });
    expect(await activePromo({ ...base, endsAt: '2026-12-26T00:00:00+05:30' }, undefined, {}, NOW)).toEqual({ enabled: false });
    expect(await activePromo({ ...base, audience: 'city', cityIds: ['c1'] }, 'c2', {}, NOW)).toEqual({ enabled: false });
    expect(await activePromo({ ...base, audience: 'city', cityIds: ['c1'] }, undefined, {}, NOW)).toEqual({ enabled: false });
    expect(await activePromo({ ...base, audience: 'city', cityIds: ['c1'] }, 'c1', {}, NOW)).toMatchObject({ enabled: true });
    expect(await activePromo({ ...base, startsAt: 'not-a-date' }, undefined, {}, NOW)).toEqual({ enabled: false });
  });

  it('schedule boundaries are exact instants (IST offsets honoured, start inclusive, end exclusive)', async () => {
    // 12:00 IST == 06:30 UTC
    expect(await activePromo({ ...base, startsAt: '2026-12-26T12:00:00+05:30' }, undefined, {}, NOW)).toMatchObject({ enabled: true });
    expect(await activePromo({ ...base, startsAt: '2026-12-26T12:00:01+05:30' }, undefined, {}, NOW)).toEqual({ enabled: false });
    expect(await activePromo({ ...base, endsAt: '2026-12-26T06:30:00Z' }, undefined, {}, NOW)).toEqual({ enabled: false });
    expect(await activePromo({ ...base, endsAt: '2026-12-26T12:00:01+05:30' }, undefined, {}, NOW)).toMatchObject({ enabled: true });
  });

  it('new users only: needs a rider with zero completed trips; no rider context → inactive', async () => {
    const slot = { ...base, audience: 'new' };
    expect(await activePromo(slot, undefined, {}, NOW)).toEqual({ enabled: false });
    expect(await activePromo(slot, undefined, { riderId: 'not-an-id' }, NOW)).toEqual({ enabled: false });
    const fresh = await newRider();
    expect(await activePromo(slot, undefined, { riderId: fresh.id }, NOW)).toMatchObject({ enabled: true, audience: 'new' });
    const returning = await newRider();
    await seedRideDoc({ riderId: new Types.ObjectId(returning.id) });
    expect(await activePromo(slot, undefined, { riderId: returning.id }, NOW)).toEqual({ enabled: false });
    // A cancelled ride does not make you a returning rider.
    const cancelledOnly = await newRider();
    await seedRideDoc({ riderId: new Types.ObjectId(cancelledOnly.id), status: 'cancelled_by_rider' });
    expect(await activePromo(slot, undefined, { riderId: cancelledOnly.id }, NOW)).toMatchObject({ enabled: true });
  });

  it('key changes whenever the promo is edited or replaced, and is stable otherwise', () => {
    const k = promoKey({ ...base, imageUrl: 'https://cdn.example.com/a.webp' });
    expect(promoKey({ imageUrl: 'https://cdn.example.com/a.webp', ...base })).toBe(k); // key order does not matter
    expect(promoKey({ ...base, imageUrl: 'https://cdn.example.com/b.webp' })).not.toBe(k);
    expect(promoKey({ ...base, title: 'Ride offer!' })).not.toBe(k);
    expect(promoKey({ ...base, frequency: 'daily' })).not.toBe(k);
  });
});

describe('home promo: bootstrap per viewer', () => {
  it('new_users promo: new rider sees it, returning rider and signed-out callers do not', async () => {
    await setPromo({ ...base, audience: 'new' });
    const fresh = await newRider();
    const returning = await newRider();
    await seedRideDoc({ riderId: new Types.ObjectId(returning.id) });

    expect(await bootPromo(fresh.token)).toMatchObject({ enabled: true, title: 'Ride offer', audience: 'new' });
    expect(await bootPromo(returning.token)).toEqual({ enabled: false });
    expect(await bootPromo()).toEqual({ enabled: false });
    expect(await bootPromo('garbage.token.value')).toEqual({ enabled: false }); // bad token: ignored, never 401
  });

  it('shared bootstrap cache never leaks one viewer\'s promo to another', async () => {
    await setPromo({ ...base, audience: 'new' });
    const fresh = await newRider();
    const returning = await newRider();
    await seedRideDoc({ riderId: new Types.ObjectId(returning.id) });
    const url = '/api/v1/app/bootstrap?app=customer&platform=android&build=999';
    const a = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${fresh.token}` } });
    const b = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${returning.token}` } });
    expect(a.json().data.promo.enabled).toBe(true);
    expect(b.json().data.promo).toEqual({ enabled: false });
  });

  it('all_users promo is shown to everyone; key changes after Admin edits it', async () => {
    await setPromo({ ...base, audience: 'all', imageUrl: 'https://cdn.example.com/a.webp' });
    const r = await newRider();
    const signedIn = await bootPromo(r.token);
    const anon = await bootPromo();
    expect(signedIn).toMatchObject({ enabled: true, imageUrl: 'https://cdn.example.com/a.webp' });
    expect(anon.key).toBe(signedIn.key);

    await setPromo({ ...base, audience: 'all', imageUrl: 'https://cdn.example.com/b.webp' });
    const after = await bootPromo();
    expect(after.key).not.toBe(signedIn.key);
  });

  it('city audience: only riders located in a listed city', async () => {
    const city = await City.findOne();
    await setPromo({ ...base, audience: 'city', cityIds: [String(city!._id)] });
    const inCity = await app.inject({
      method: 'GET',
      url: `/api/v1/app/bootstrap?app=customer&platform=android&build=${buildSeq++}&lat=17.9689&lng=79.5941`,
    });
    expect(inCity.json().data.promo).toMatchObject({ enabled: true });
    await setPromo({ ...base, audience: 'city', cityIds: [String(new Types.ObjectId())] });
    const otherCity = await app.inject({
      method: 'GET',
      url: `/api/v1/app/bootstrap?app=customer&platform=android&build=${buildSeq++}&lat=17.9689&lng=79.5941`,
    });
    expect(otherCity.json().data.promo).toEqual({ enabled: false });
  });
});
