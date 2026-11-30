import { afterEach, describe, expect, it, vi } from 'vitest';
import { app, setupTestApp } from './helpers.js';
import { buildCityTopic, isTopicQuietHours } from '../src/modules/push/topics.js';

setupTestApp();

let cached: { authorization: string } | undefined;
async function adminAuth() {
  if (cached) return cached;
  const r = await app.inject({
    method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' },
  });
  cached = { authorization: `Bearer ${r.json().data.accessToken as string}` };
  return cached;
}

const post = async (payload: object) =>
  app.inject({ method: 'POST', url: '/api/v1/admin/push/topic', headers: await adminAuth(), payload });

/** Fake only the clock: 10:00 IST = 04:30 UTC (daytime), 22:00 IST = 16:30 UTC (quiet hours). */
const at = (iso: string) => vi.useFakeTimers({ toFake: ['Date'], now: new Date(iso) });
const DAY = '2026-03-10T04:30:00Z';
const NIGHT = '2026-03-10T16:30:00Z';

afterEach(() => vi.useRealTimers());

describe('topic names', () => {
  it('are lowercase city_<slug>_<app>, built in one place', () => {
    expect(buildCityTopic('Huzurabad', 'customer')).toBe('city_huzurabad_customer');
    expect(buildCityTopic(' warangal ', 'pilot')).toBe('city_warangal_pilot');
    expect(buildCityTopic('Hanamkonda West!', 'pilot')).toBe('city_hanamkonda_west_pilot');
  });

  it('quiet hours run 21:00 to 08:00 IST', () => {
    expect(isTopicQuietHours(new Date('2026-03-10T15:29:00Z'))).toBe(false); // 20:59
    expect(isTopicQuietHours(new Date('2026-03-10T15:30:00Z'))).toBe(true); // 21:00
    expect(isTopicQuietHours(new Date('2026-03-10T02:29:00Z'))).toBe(true); // 07:59
    expect(isTopicQuietHours(new Date('2026-03-10T02:30:00Z'))).toBe(false); // 08:00
  });
});

describe('admin topic push', () => {
  it('lists the valid topics and deep links, matching what bootstrap hands the apps', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/push/topics', headers: await adminAuth() });
    expect(res.statusCode).toBe(200);
    const { topics, deepLinks } = res.json().data;
    expect(topics).toEqual(
      expect.arrayContaining([
        { citySlug: 'warangal', cityName: 'Warangal', app: 'customer', topic: 'city_warangal_customer' },
        { citySlug: 'warangal', cityName: 'Warangal', app: 'pilot', topic: 'city_warangal_pilot' },
      ]),
    );
    expect(deepLinks.customer.map((d: { key: string }) => d.key)).toEqual(['', 'offers', 'student-verification', 'notifications']);
    expect(deepLinks.pilot.map((d: { key: string }) => d.key)).toEqual(['', 'kyc', 'earnings']);

    for (const a of ['customer', 'pilot']) {
      const boot = await app.inject({ method: 'GET', url: `/api/v1/app/bootstrap?app=${a}&citySlug=warangal` });
      if (boot.statusCode === 200 && boot.json().data?.topics?.city) {
        expect(boot.json().data.topics.city).toBe(`city_warangal_${a}`);
      }
    }
  });

  it('rejects unknown cities, unknown topics and links that are not in the list', async () => {
    at(DAY);
    const base = { title: 'Hi', body: 'There' };
    expect((await post({ ...base, citySlug: 'atlantis', audience: 'customer' })).statusCode).toBe(400);
    expect((await post({ ...base, topic: 'city_warangal' })).statusCode).toBe(400);
    expect((await post({ ...base, topic: 'all_users' })).statusCode).toBe(400);
    expect((await post({ ...base })).statusCode).toBe(400);
    expect((await post({ ...base, citySlug: 'warangal', audience: 'customer', deepLink: 'wallet/steal' })).statusCode).toBe(400);
    // "offers" exists for customers only, so it cannot go to pilots (or to both).
    expect((await post({ ...base, citySlug: 'warangal', audience: 'pilot', deepLink: 'offers' })).statusCode).toBe(400);
    expect((await post({ ...base, citySlug: 'warangal', audience: 'both', deepLink: 'offers' })).statusCode).toBe(400);
    // The old free-text route is closed for topics.
    const old = await app.inject({
      method: 'POST', url: '/api/v1/admin/push/send', headers: await adminAuth(), payload: { ...base, topic: 'city_warangal_customer' },
    });
    expect(old.statusCode).toBe(400);
  });

  it('audience "both" targets the customer and pilot topics and is logged', async () => {
    at(DAY);
    const res = await post({ title: 'Heavy rain', body: 'Ride safe', citySlug: 'Warangal', audience: 'both' });
    expect(res.statusCode).toBe(200);
    const { results } = res.json().data;
    expect(results.map((r: { topic: string }) => r.topic).sort()).toEqual(['city_warangal_customer', 'city_warangal_pilot']);

    const exact = await post({ title: 'Offer', body: 'Today only', topic: 'city_warangal_customer', deepLink: 'offers' });
    expect(exact.statusCode).toBe(200);
    expect(exact.json().data.results).toHaveLength(1);

    const hist = (await app.inject({ method: 'GET', url: '/api/v1/admin/push/topic-history', headers: await adminAuth() })).json().data.items;
    expect(hist).toHaveLength(2);
    expect(hist[0]).toMatchObject({ title: 'Offer', audience: 'customer', deepLink: 'offers', urgentOverride: false, adminId: 'ops@prila.local' });
    expect(hist[1]).toMatchObject({ title: 'Heavy rain', audience: 'both', topics: ['city_warangal_customer', 'city_warangal_pilot'] });
  });

  it('blocks sends during quiet hours unless urgent override is set', async () => {
    at(NIGHT);
    const blocked = await post({ title: 'Hi', body: 'There', citySlug: 'warangal', audience: 'customer' });
    expect(blocked.statusCode).toBe(400);
    expect(blocked.json().error).toMatchObject({
      code: 'QUIET_HOURS',
      message: 'Quiet hours active (9 PM – 8 AM IST). Enable urgent override to send now.',
    });
    const urgent = await post({ title: 'Outage', body: 'Service paused', citySlug: 'warangal', audience: 'customer', urgentOverride: true });
    expect(urgent.statusCode).toBe(200);
    const hist = (await app.inject({ method: 'GET', url: '/api/v1/admin/push/topic-history', headers: await adminAuth() })).json().data.items;
    expect(hist[0]).toMatchObject({ title: 'Outage', urgentOverride: true });
  });

  it('is admin only', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/v1/admin/push/topics' });
    expect(r.statusCode).toBe(401);
  });
});
