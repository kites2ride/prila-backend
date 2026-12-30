import { describe, expect, it } from 'vitest';
import { setupTestApp } from './helpers.js';
import { api, login } from './security/util.js';
import { AnalyticsEvent } from '../src/modules/analytics/model.js';

setupTestApp();

const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));

describe('POST /analytics/events payload caps', () => {
  it('accepts a normal event (the apps also send `app`, which is ignored) and stores it', async () => {
    const r = await login('customer', '9800000401');
    const res = await api('POST', '/analytics/events', {
      token: r.access,
      body: { name: 'screen_time', app: 'customer', props: { screen: 'home', ...keys(28) }, durationSec: 42, platform: 'android' },
    });
    expect(res.status).toBe(200);
    const doc = await AnalyticsEvent.findOne({ name: 'screen_time' }).lean();
    expect(doc!.app).toBe('customer');
    expect((doc!.props as Record<string, unknown>).durationSec).toBe(42);
    // exactly at the key cap is fine
    expect((await api('POST', '/analytics/events', { token: r.access, body: { name: 'x', props: keys(30) } })).status).toBe(200);
  });

  it('rejects props with more than 30 keys', async () => {
    const r = await login('customer', '9800000402');
    const res = await api('POST', '/analytics/events', { token: r.access, body: { name: 'x', props: keys(31) } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(res.body.error.details)).toContain('at most 30 keys');
    expect(await AnalyticsEvent.countDocuments({})).toBe(0);
  });

  it('rejects props larger than 4 KB of JSON (few keys, big values) and counts bytes, not characters', async () => {
    const p = await login('pilot', '9800000403');
    const big = await api('POST', '/analytics/events', { token: p.access, body: { name: 'x', props: { blob: 'a'.repeat(4100) } } });
    expect(big.status).toBe(400);
    expect(JSON.stringify(big.body.error.details)).toContain('4096 bytes');
    // ~1.5k characters but 3 bytes each in UTF-8 => over 4 KB
    const multibyte = await api('POST', '/analytics/events', { token: p.access, body: { name: 'x', props: { s: 'अ'.repeat(1500) } } });
    expect(multibyte.status).toBe(400);
    // nested objects count too
    const nested = await api('POST', '/analytics/events', { token: p.access, body: { name: 'x', props: { a: { b: { c: 'z'.repeat(5000) } } } } });
    expect(nested.status).toBe(400);
    // just under the cap is fine
    const ok = await api('POST', '/analytics/events', { token: p.access, body: { name: 'x', props: { blob: 'a'.repeat(3900) } } });
    expect(ok.status).toBe(200);
    expect(await AnalyticsEvent.countDocuments({})).toBe(1);
  });

  it('bounds the other fields and refuses a huge body before it is parsed', async () => {
    const r = await login('customer', '9800000404');
    const send = (body: unknown) => api('POST', '/analytics/events', { token: r.access, body });
    expect((await send({ name: 'n'.repeat(65) })).status).toBe(400);
    expect((await send({ name: 'x', sessionId: 's'.repeat(65) })).status).toBe(400);
    expect((await send({ name: 'x', durationSec: 1e12 })).status).toBe(400);
    expect((await send({ name: 'x', props: { ['k'.repeat(65)]: 1 } })).status).toBe(400);
    const huge = await send({ name: 'x', props: { blob: 'a'.repeat(200 * 1024) } });
    expect(huge.status).toBe(413);
    expect(await AnalyticsEvent.countDocuments({})).toBe(0);
  });
});
