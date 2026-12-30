import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { app, setupTestApp } from './helpers.js';
import { AdCampaign } from '../src/modules/ads/model.js';
import { call, newPilot, newRider } from './flow.js';

setupTestApp();

async function adminToken() {
  const r = await app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' } });
  return r.json().data.accessToken as string;
}

/** A noisy PNG so compression is actually exercised. */
async function png(width: number, height: number) {
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 7919) % 256;
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

function multipart(slot: string | null, file: Buffer | null, mime = 'image/png') {
  const b = 'XBOUNDARYX';
  const parts: Buffer[] = [];
  if (slot) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="slot"\r\n\r\n${slot}\r\n`));
  if (file) {
    parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: ${mime}\r\n\r\n`));
    parts.push(file, Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${b}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
}

async function upload(token: string | null, slot: string | null, file: Buffer | null, mime?: string) {
  const { payload, headers } = multipart(slot, file, mime);
  return app.inject({
    method: 'POST',
    url: '/api/v1/admin/ads/upload',
    payload,
    headers: { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
}

const base = {
  title: 'Sale',
  advertiserName: 'Shop',
  slot: 'HOME_BANNER',
  imageUrlEn: 'https://cdn.test/a.webp',
};

async function create(token: string, over: Record<string, unknown> = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/admin/ads',
    headers: { authorization: `Bearer ${token}` },
    payload: { ...base, ...over },
  });
}

describe('ad creative upload', () => {
  it('requires admin auth', async () => {
    const res = await upload(null, 'HOME_BANNER', await png(1280, 720));
    expect(res.statusCode).toBe(401);
  });

  it('rejects a wrong aspect ratio with 400 and the required size', async () => {
    const t = await adminToken();
    const res = await upload(t, 'BOOKING_SEARCHING', await png(1280, 720)); // 16:9 into a 16:5 slot
    expect(res.statusCode).toBe(400);
    const err = res.json().error;
    expect(err.code).toBe('ASPECT_RATIO_MISMATCH');
    expect(err.message).toContain('16:5');
    expect(err.message).toContain('1280×400');
  });

  it('accepts a ratio inside the ±3% tolerance and rejects just outside', async () => {
    const t = await adminToken();
    expect((await upload(t, 'HOME_BANNER', await png(1280, 730))).statusCode).toBe(200);
    expect((await upload(t, 'HOME_BANNER', await png(1280, 780))).statusCode).toBe(400);
  });

  it('converts a valid image to a resized WebP and returns a hosted URL', async () => {
    const t = await adminToken();
    const res = await upload(t, 'HOME_BANNER', await png(1920, 1080));
    expect(res.statusCode).toBe(200);
    const d = res.json().data;
    expect(d).toMatchObject({ aspectRatio: '16:9', width: 1280, height: 720 });
    expect(d.imageUrl).toMatch(/^http:\/\/cdn\.test\/uploads\/ads\/[0-9a-f-]{36}\.webp$/);
    const file = path.join(os.tmpdir(), 'prila-test-uploads', 'ads', d.imageUrl.split('/').pop());
    expect(existsSync(file)).toBe(true);
    const meta = await sharp(file).metadata();
    expect(meta.format).toBe('webp');
    // and it is served statically
    const served = await app.inject({ method: 'GET', url: new URL(d.imageUrl).pathname });
    expect(served.statusCode).toBe(200);
    expect(served.headers['content-type']).toBe('image/webp');
  });

  it('rejects non-images, wrong mime types, bad slots and missing files', async () => {
    const t = await adminToken();
    expect((await upload(t, 'HOME_BANNER', Buffer.from('not an image'))).statusCode).toBe(400);
    expect((await upload(t, 'HOME_BANNER', await png(1280, 720), 'image/gif')).statusCode).toBe(400);
    expect((await upload(t, 'NOPE', await png(1280, 720))).statusCode).toBe(400);
    expect((await upload(t, 'HOME_BANNER', null)).statusCode).toBe(400);
  });

  it('rejects files over 5 MB', async () => {
    const t = await adminToken();
    const res = await upload(t, 'HOME_BANNER', Buffer.alloc(5 * 1024 * 1024 + 10, 1));
    expect(res.statusCode).toBe(413);
  });
});

describe('ad admin CRUD', () => {
  it('derives aspectRatio from slot and validates CTA', async () => {
    const t = await adminToken();
    const ok = await create(t, { slot: 'ACTIVE_RIDE', ctaType: 'IN_APP', ctaValue: '/coupons' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toMatchObject({ aspectRatio: '16:5', ctaValue: '/coupons', isActive: true, priority: 1, targetDistricts: [] });
    expect((await create(t, { ctaType: 'WEB_URL', ctaValue: 'http://x.com' })).statusCode).toBe(400);
    expect((await create(t, { ctaType: 'CALL', ctaValue: 'abc' })).statusCode).toBe(400);
    expect((await create(t, { imageUrlEn: 'data:image/png;base64,AAAA' })).statusCode).toBe(400);
    expect((await create(t, { startAt: '2030-01-02', endAt: '2030-01-01' })).statusCode).toBe(400);
    const call = await create(t, { ctaType: 'CALL', ctaValue: '+91 98765-43210' });
    expect(call.json().data.ctaValue).toBe('tel:+919876543210');
  });

  it('lists with slot/status filters, patches, deletes, and is admin-only', async () => {
    const t = await adminToken();
    const a = (await create(t, { title: 'A' })).json().data;
    await create(t, { title: 'B', slot: 'POST_RIDE', isActive: false });
    await create(t, { title: 'C', startAt: '2099-01-01' });
    const h = { authorization: `Bearer ${t}` };
    const list = async (qs: string) =>
      (await app.inject({ method: 'GET', url: `/api/v1/admin/ads${qs}`, headers: h })).json().data.map((x: { title: string }) => x.title).sort();
    expect(await list('')).toEqual(['A', 'B', 'C']);
    expect(await list('?slot=POST_RIDE')).toEqual(['B']);
    expect(await list('?status=inactive')).toEqual(['B']);
    expect(await list('?status=scheduled')).toEqual(['C']);
    expect(await list('?status=active')).toEqual(['A']);

    const p = await app.inject({ method: 'PATCH', url: `/api/v1/admin/ads/${a.id}`, headers: h, payload: { isActive: false, slot: 'BOOKING_SEARCHING' } });
    expect(p.json().data).toMatchObject({ isActive: false, aspectRatio: '16:5' });
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/admin/ads/${a.id}`, headers: h })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/admin/ads/${a.id}`, headers: h })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/ads' })).statusCode).toBe(401);
  });
});

describe('GET /ads/active + tracking', () => {
  it('filters by slot, window, active flag, district (case-insensitive) and orders by priority', async () => {
    const t = await adminToken();
    const past = '2020-01-01T00:00:00Z';
    const future = '2099-01-01T00:00:00Z';
    await create(t, { title: 'all-low', priority: 1 });
    await create(t, { title: 'all-high', priority: 5 });
    await create(t, { title: 'warangal', targetDistricts: ['Warangal'], priority: 3 });
    await create(t, { title: 'hyd', targetDistricts: ['Hyderabad'], priority: 9 });
    await create(t, { title: 'off', isActive: false, priority: 50 });
    await create(t, { title: 'not-yet', startAt: future, priority: 50 });
    await create(t, { title: 'ended', endAt: past, priority: 50 });
    await create(t, { title: 'in-window', startAt: past, endAt: future, priority: 2 });
    await create(t, { title: 'other-slot', slot: 'POST_RIDE', priority: 50 });
    const get = async (qs: string) =>
      (await app.inject({ method: 'GET', url: `/api/v1/ads/active${qs}` })).json().data.map((x: { title: string }) => x.title);

    expect(await get('?slot=HOME_BANNER&district=WARANGAL')).toEqual(['all-high', 'warangal', 'in-window', 'all-low']);
    expect(await get('?slot=HOME_BANNER&district=hyderabad')).toEqual(['hyd', 'all-high', 'in-window', 'all-low']);
    expect(await get('?slot=HOME_BANNER')).toEqual(['all-high', 'in-window', 'all-low']);
    expect(await get('?slot=POST_RIDE')).toEqual(['other-slot']);
    expect((await app.inject({ method: 'GET', url: '/api/v1/ads/active?slot=BAD' })).statusCode).toBe(400);
  });

  it('serves the Telugu creative for lang=te with English fallback', async () => {
    const t = await adminToken();
    await create(t, { title: 'te', imageUrlTe: 'https://cdn.test/te.webp', priority: 2 });
    await create(t, { title: 'en-only', priority: 1 });
    const urls = (await app.inject({ method: 'GET', url: '/api/v1/ads/active?slot=HOME_BANNER&lang=te' })).json().data.map((x: { imageUrl: string }) => x.imageUrl);
    expect(urls).toEqual(['https://cdn.test/te.webp', 'https://cdn.test/a.webp']);
    const en = (await app.inject({ method: 'GET', url: '/api/v1/ads/active?slot=HOME_BANNER' })).json().data[0];
    expect(en.imageUrl).toBe('https://cdn.test/a.webp'.replace('a.webp', 'a.webp'));
    expect(en).not.toHaveProperty('impressionsCount');
  });

  it('atomically counts impressions and clicks', async () => {
    const t = await adminToken();
    const id = (await create(t)).json().data.id;
    const rider = await newRider();
    await Promise.all(Array.from({ length: 10 }, () => call(rider.token, 'POST', `/ads/${id}/impression`)));
    await call(rider.token, 'POST', `/ads/${id}/click`);
    const doc = await AdCampaign.findById(id).lean();
    expect(doc).toMatchObject({ impressionsCount: 10, clicksCount: 1 });
    expect((await call(rider.token, 'POST', '/ads/nope/click')).statusCode).toBe(400);
  });

  it('views and clicks count only for a signed-in rider, at most 30 a minute each', async () => {
    const ad = await AdCampaign.create({ title: 'Ad', advertiserName: 'Shop', slot: 'HOME_BANNER', aspectRatio: '16:9', imageUrlEn: 'https://cdn.test/a.webp' });
    const id = String(ad._id);
    const pilot = await newPilot({}, false);
    for (const kind of ['impression', 'click']) {
      expect((await app.inject({ method: 'POST', url: `/api/v1/ads/${id}/${kind}` })).statusCode).toBe(401);
      expect((await call(pilot.token, 'POST', `/ads/${id}/${kind}`)).statusCode).toBe(403);
    }
    expect(await AdCampaign.findById(id).lean()).toMatchObject({ impressionsCount: 0, clicksCount: 0 });
    expect((await app.inject({ method: 'GET', url: '/api/v1/ads/active?slot=HOME_BANNER' })).statusCode).toBe(200); // still public

    const rider = await newRider();
    const codes: number[] = [];
    for (let i = 0; i < 32; i++) codes.push((await call(rider.token, 'POST', `/ads/${id}/impression`)).statusCode);
    expect(codes.filter((c) => c === 200)).toHaveLength(30);
    expect(codes.slice(30)).toEqual([429, 429]);
    // Another rider on the same IP is not affected.
    expect((await call((await newRider()).token, 'POST', `/ads/${id}/impression`)).statusCode).toBe(200);
    expect((await AdCampaign.findById(id).lean())!.impressionsCount).toBe(31);
  });
});

describe('ad schedule window (optional start/end)', () => {
  const S = '2030-01-01T10:00:00.000Z';
  const E = '2030-02-01T10:00:00.000Z';
  // Signed directly: earlier tests in this file already used up the admin login rate limit.
  const token = async () => app.jwt.sign({ sub: 'ops@prila.local', typ: 'admin' });

  it('create: blank / "" / start-only / end-only are valid; end <= start is 400 with the exact message', async () => {
    const t = await token();
    const ok = async (over: Record<string, unknown>) => {
      const res = await create(t, over);
      expect(res.statusCode, res.body).toBe(200);
      return res.json().data;
    };
    expect(await ok({})).toMatchObject({ startAt: null, endAt: null });
    expect(await ok({ startAt: '', endAt: '' })).toMatchObject({ startAt: null, endAt: null });
    expect(await ok({ startAt: '  ', endAt: null })).toMatchObject({ startAt: null, endAt: null });
    expect((await ok({ startAt: S })).endAt).toBeNull();
    expect((await ok({ startAt: S, endAt: '' })).startAt).toBe(S);
    expect((await ok({ endAt: E })).startAt).toBeNull();
    expect((await ok({ startAt: S, endAt: E })).endAt).toBe(E);
    for (const over of [{ startAt: E, endAt: S }, { startAt: S, endAt: S }]) {
      const res = await create(t, over);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
      expect(res.json().error.message).toBe('End date must be after start date');
    }
    const bad = await create(t, { startAt: 'not-a-date' });
    expect(bad.statusCode).toBe(400);
  });

  it('update: null clears a stored date, "" is treated as clear, omitted leaves it, and the stored other bound is still checked', async () => {
    const t = await token();
    const h = { authorization: `Bearer ${t}` };
    const id = (await create(t, { startAt: S, endAt: E })).json().data.id;
    const patch = (payload: Record<string, unknown>) => app.inject({ method: 'PATCH', url: `/api/v1/admin/ads/${id}`, headers: h, payload });
    const a = await patch({ title: 'renamed' });
    expect(a.json().data).toMatchObject({ startAt: S, endAt: E });
    const b = await patch({ endAt: null });
    expect(b.statusCode, b.body).toBe(200);
    expect(b.json().data).toMatchObject({ startAt: S, endAt: null });
    const c = await patch({ startAt: '' });
    expect(c.statusCode).toBe(200);
    expect(c.json().data).toMatchObject({ startAt: null, endAt: null });
    expect((await patch({ endAt: E })).statusCode).toBe(200); // end only, no start
    const bad = await patch({ startAt: '2030-03-01T00:00:00.000Z' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.message).toBe('End date must be after start date');
  });

  it('serving treats null start/end as unbounded', async () => {
    const t = await token();
    const oe = await create(t, { title: 'open-ended', slot: 'POST_RIDE', startAt: '', endAt: '' });
    expect(oe.statusCode, oe.body).toBe(200);
    await create(t, { title: 'future', slot: 'POST_RIDE', startAt: S });
    const res = await app.inject({ method: 'GET', url: '/api/v1/ads/active?slot=POST_RIDE' });
    expect(res.json().data.map((a: { title: string }) => a.title)).toEqual(['open-ended']);
  });
});
