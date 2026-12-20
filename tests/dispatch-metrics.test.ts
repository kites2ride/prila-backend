import { beforeEach, describe, expect, it } from 'vitest';
import { dispatchStats } from '../src/modules/dispatch/stats.js';
import { locationStore } from '../src/modules/dispatch/locationStore.js';
import { app, setupTestApp } from './helpers.js';

setupTestApp();

async function adminToken() {
  const login = await app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' } });
  return login.json().data.accessToken as string;
}

describe('GET /health and /admin/dispatch/metrics', () => {
  beforeEach(() => dispatchStats.reset());

  it('health is public and exposes no socket / tracking gauges', async () => {
    locationStore.upsert({
      pilotId: 'p1', lat: 17.9, lng: 79.5, cell: 'c', updatedAt: Date.now(), idleSince: Date.now(),
      status: 'idle', serviceTypes: ['bike'], online: true,
    });
    const res = await app.inject({ method: 'GET', url: '/api/v1/health' });
    const data = res.json().data;
    expect(Object.keys(data).sort()).toEqual(['db', 'status', 'uptimeSec']);
  });

  it('metrics include in-memory match stats and 24 h bounded DB counts', async () => {
    for (const ms of [2000, 4000, 6000]) dispatchStats.recordMatch(ms);
    dispatchStats.recordTimeout();
    dispatchStats.recordNoPilot();
    dispatchStats.recordNoPilot();
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/dispatch/metrics', headers: { authorization: `Bearer ${await adminToken()}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      avgMatchMs: 4000,
      p90MatchMs: 6000,
      offerTimeoutsLast1h: 1,
      noPilotLast1h: 2,
      activeRides: 0,
      noPilotRides: 0,
      completedRides: 0,
    });
  });
});
