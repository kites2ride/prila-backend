import { describe, expect, it } from 'vitest';
import { dispatchStats } from '../src/modules/dispatch/stats.js';
import { locationStore } from '../src/modules/dispatch/locationStore.js';
import { FraudFlag } from '../src/modules/fraud/model.js';
import { Pilot } from '../src/modules/auth/model.js';
import { locationSchema, pilotOnlineSchema } from '../src/modules/rides/schemas.js';
import { setupTestApp } from './helpers.js';
import { call, newPilot, PICKUP } from './flow.js';

setupTestApp();

const ping = (token: string, body: object) => call(token, 'POST', '/pilot/location', { lat: PICKUP.lat, lng: PICKUP.lng, ...body });

describe('locationSchema keeps the anti-spoof fields', () => {
  it('preserves isMocked, accuracy / accuracyM and recordedAt (ISO or epoch ms)', () => {
    const iso = new Date().toISOString();
    const parsed = locationSchema.parse({ lat: 17.9, lng: 79.5, isMocked: true, accuracy: 12.5, accuracyM: 12.5, recordedAt: iso });
    expect(parsed).toMatchObject({ isMocked: true, accuracy: 12.5, accuracyM: 12.5, recordedAt: iso });
    expect(locationSchema.parse({ lat: 1, lng: 1, recordedAt: Date.now() }).recordedAt).toBeTypeOf('number');
    expect(pilotOnlineSchema.parse({ online: true, lat: 1, lng: 1, isMocked: false }).isMocked).toBe(false);
  });

  it('rejects junk values', () => {
    expect(locationSchema.safeParse({ lat: 1, lng: 1, accuracy: -1 }).success).toBe(false);
    expect(locationSchema.safeParse({ lat: 1, lng: 1, accuracy: 1e9 }).success).toBe(false);
    expect(locationSchema.safeParse({ lat: 1, lng: 1, recordedAt: 'yesterday' }).success).toBe(false);
    expect(locationSchema.safeParse({ lat: 1, lng: 1, isMocked: 'yes' }).success).toBe(false);
  });
});

describe('POST /pilot/location', () => {
  it('a mocked ping is rejected (location NOT updated), counted and flagged', async () => {
    const pilot = await newPilot();
    const before = locationStore.get(pilot.id)!;
    const res = await ping(pilot.token, { lat: PICKUP.lat + 0.0003, isMocked: true });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ ok: false, reason: 'mock_location' });
    const after = locationStore.get(pilot.id)!;
    expect(after.lat).toBe(before.lat);
    expect(after.lng).toBe(before.lng);
    const doc = (await Pilot.findById(pilot.id))!;
    expect(doc.mockLocationCount).toBe(1);
    expect(doc.locationMockFlagged).toBe(true);
    expect(await FraudFlag.countDocuments({ type: 'MOCK_LOCATION', pilotId: pilot.id })).toBe(1);
    await ping(pilot.token, { lat: PICKUP.lat + 0.0003, isMocked: true }); // counted again, but one flag per hour
    expect((await Pilot.findById(pilot.id))!.mockLocationCount).toBe(2);
    expect(await FraudFlag.countDocuments({ type: 'MOCK_LOCATION', pilotId: pilot.id })).toBe(1);
  });

  it('isMocked:false and accuracy / recordedAt pass through to a normal accepted ping', async () => {
    const pilot = await newPilot();
    const res = await ping(pilot.token, { lat: PICKUP.lat + 0.0001, isMocked: false, accuracy: 8, recordedAt: new Date().toISOString() });
    expect(res.json().data.ok).toBe(true);
    expect(locationStore.get(pilot.id)!.accuracyM).toBe(8);
    // inaccurate fixes are still refused by the dispatch accuracy limit (accuracy now reaches intake)
    const bad = await ping(pilot.token, { lat: PICKUP.lat + 0.0002, accuracy: 900 });
    expect(bad.json().data).toMatchObject({ ok: false, reason: 'accuracy_too_low' });
  });

  it('a phone clock far from server time is replaced by server time and counted', async () => {
    const pilot = await newPilot();
    const skewBefore = dispatchStats.spoofCounters().clockSkewLast1h;
    const old = new Date(Date.now() - 10 * 60_000).toISOString();
    const res = await ping(pilot.token, { lat: PICKUP.lat + 0.0001, recordedAt: old });
    expect(res.json().data.ok).toBe(true);
    expect(Math.abs(locationStore.get(pilot.id)!.updatedAt - Date.now())).toBeLessThan(10_000);
    expect(dispatchStats.spoofCounters().clockSkewLast1h).toBe(skewBefore + 1);
  });

  it('a recordedAt far in the future is rejected', async () => {
    const pilot = await newPilot();
    const res = await ping(pilot.token, { lat: PICKUP.lat + 0.0001, recordedAt: Date.now() + 24 * 3600_000 });
    expect(res.json().data).toMatchObject({ ok: false, reason: 'bad_timestamp' });
  });
});

describe('POST /pilot/online', () => {
  it('refuses to go online from a mocked location', async () => {
    const pilot = await newPilot({}, false);
    const res = await call(pilot.token, 'POST', '/pilot/online', { online: true, lat: PICKUP.lat, lng: PICKUP.lng, isMocked: true });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('MOCK_LOCATION');
    expect((await Pilot.findById(pilot.id))!.online).toBeFalsy();
    expect(await FraudFlag.countDocuments({ type: 'MOCK_LOCATION', pilotId: pilot.id })).toBe(1);
    const ok = await call(pilot.token, 'POST', '/pilot/online', { online: true, lat: PICKUP.lat, lng: PICKUP.lng, isMocked: false });
    expect(ok.statusCode).toBe(200);
  });
});
