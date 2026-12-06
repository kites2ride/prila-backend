import { describe, expect, it } from 'vitest';
import { app, setupTestApp } from './helpers.js';
import { City, FareRule } from '../src/modules/app/model.js';
import { calculateFare } from '../src/modules/rides/fare.js';

setupTestApp();

async function adminToken() {
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    payload: { email: 'ops@prila.local', password: 'adminpass' },
  });
  return login.json().data.accessToken as string;
}

describe('city default fare rules', () => {
  it('creating a city seeds all four fare rules and auto can be priced', async () => {
    const token = await adminToken();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/cities',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Testpur', slug: 'testpur', center: { lat: 17.5, lng: 78.5 }, services: ['auto'] },
    });
    expect(res.statusCode).toBe(200);
    const cityId = res.json().data.id as string;

    const rules = await FareRule.find({ cityId }).lean();
    expect(rules.map((r) => r.serviceType).sort()).toEqual(['auto', 'bike', 'logistics', 'parcel']);

    const fare = await calculateFare({ cityId, serviceType: 'auto', distanceM: 5000, durationSec: 600 });
    expect(fare.totalPaise).toBeGreaterThan(0);
  });

  it('editing a city never overwrites tuned rules', async () => {
    const token = await adminToken();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/cities',
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Keepur', slug: 'keepur', center: { lat: 17.6, lng: 78.6 } },
    });
    const cityId = created.json().data.id as string;
    await FareRule.updateOne({ cityId, serviceType: 'auto' }, { $set: { baseFarePaise: 9999 } });
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/cities/${cityId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { name: 'Keepur', slug: 'keepur', center: { lat: 17.6, lng: 78.6 } },
    });
    expect((await FareRule.findOne({ cityId, serviceType: 'auto' }).lean())?.baseFarePaise).toBe(9999);
  });

  it('missing rule gives FARE_RULE_NOT_FOUND with a rider-friendly message', async () => {
    const city = await City.create({ name: 'Norule', slug: 'norule', enabled: true, center: { type: 'Point', coordinates: [78, 17] }, version: 1 });
    await expect(
      calculateFare({ cityId: String(city._id), serviceType: 'auto', distanceM: 1000, durationSec: 300 }),
    ).rejects.toMatchObject({
      code: 'FARE_RULE_NOT_FOUND',
      message: "Auto rides aren't available in Norule yet",
      details: { detail: 'No auto fare rule for Norule' },
    });
  });
});
