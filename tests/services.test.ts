import { describe, expect, it } from 'vitest';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';
import { configCache } from '../src/lib/cache.js';
import { ServiceConfig } from '../src/modules/services/model.js';
import { assertServiceBookable } from '../src/modules/services/service.js';

setupTestApp();

async function adminToken() {
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    payload: { email: 'ops@prila.local', password: 'adminpass' },
  });
  return login.json().data.accessToken as string;
}

async function reset() {
  await ServiceConfig.deleteMany({});
  configCache.clear();
}

describe('service visibility config', () => {
  it('seeds 4 services and serves them sorted on the public endpoint', async () => {
    await reset();
    const res = await app.inject({ method: 'GET', url: '/api/v1/config/services' });
    expect(res.statusCode).toBe(200);
    const services = res.json().data.services;
    expect(services.map((s: { serviceKey: string }) => s.serviceKey)).toEqual([
      'bike',
      'auto',
      'parcel',
      'logistics',
    ]);
    expect(services[0]).toMatchObject({ isVisible: true, isComingSoon: false, sortOrder: 1 });
  });

  it('requires admin auth for admin endpoints', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/service-visibility' });
    expect(res.statusCode).toBe(401);
  });

  it('patches a service; hiding clears coming soon; enable-all resets', async () => {
    await reset();
    const token = await adminToken();
    const headers = { authorization: `Bearer ${token}` };

    let res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/admin/service-visibility/parcel',
      headers,
      payload: { isComingSoon: true, comingSoonMessage: 'Parcel lands in March' },
    });
    expect(res.statusCode).toBe(200);
    let parcel = res.json().data.services.find((s: { serviceKey: string }) => s.serviceKey === 'parcel');
    expect(parcel).toMatchObject({ isComingSoon: true, comingSoonMessage: 'Parcel lands in March' });

    res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/admin/service-visibility/parcel',
      headers,
      payload: { isVisible: false },
    });
    parcel = res.json().data.services.find((s: { serviceKey: string }) => s.serviceKey === 'parcel');
    expect(parcel).toMatchObject({ isVisible: false, isComingSoon: false });

    // coming soon on a hidden service is rejected
    res = await app.inject({
      method: 'PATCH',
      url: '/api/v1/admin/service-visibility/parcel',
      headers,
      payload: { isComingSoon: true },
    });
    expect(res.statusCode).toBe(409);

    res = await app.inject({ method: 'POST', url: '/api/v1/admin/service-visibility/enable-all', headers });
    expect(res.statusCode).toBe(200);
    const all = res.json().data.services as { isVisible: boolean; isComingSoon: boolean }[];
    expect(all).toHaveLength(4);
    expect(all.every((s) => s.isVisible && !s.isComingSoon)).toBe(true);
  });

  it('booking guard rejects hidden and coming-soon services with 403', async () => {
    await reset();
    const token = await adminToken();
    const headers = { authorization: `Bearer ${token}` };

    await app.inject({
      method: 'PATCH',
      url: '/api/v1/admin/service-visibility/bike',
      headers,
      payload: { isVisible: false },
    });
    await expect(assertServiceBookable('bike')).rejects.toMatchObject({
      statusCode: 403,
      message: 'This service is currently unavailable.',
    });

    await app.inject({
      method: 'PATCH',
      url: '/api/v1/admin/service-visibility/auto',
      headers,
      payload: { isComingSoon: true },
    });
    await expect(assertServiceBookable('auto')).rejects.toMatchObject({
      statusCode: 403,
      message: 'Launching soon in your area!',
    });

    await expect(assertServiceBookable('parcel')).resolves.toBeUndefined();
  });

  it('estimate also rejects a hidden service (stale app cannot reach booking)', async () => {
    await reset();
    const token = await adminToken();
    await app.inject({
      method: 'PATCH',
      url: '/api/v1/admin/service-visibility/auto',
      headers: { authorization: `Bearer ${token}` },
      payload: { isVisible: false },
    });
    const { Rider } = await import('../src/modules/auth/model.js');
    const rider = await Rider.create({ ...DONE_PROFILE, phone: '9999900011' });
    const access = app.jwt.sign({ sub: String(rider._id), typ: 'access' });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/rides/estimate',
      headers: { authorization: `Bearer ${access}` },
      payload: {
        serviceType: 'auto',
        pickup: { lat: 17.9689, lng: 79.5941 },
        drop: { lat: 17.975, lng: 79.6 },
      },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('SERVICE_UNAVAILABLE');
  });
});
