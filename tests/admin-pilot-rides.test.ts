import { describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { Ride } from '../src/modules/rides/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';

setupTestApp();

async function adminHeaders() {
  const r = await app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' } });
  return { authorization: `Bearer ${r.json().data.accessToken as string}` };
}
const pt = { type: 'Point', coordinates: [79.59, 17.97] };
const ride = (riderId: Types.ObjectId, pilotId: Types.ObjectId, over: Record<string, unknown>) => ({
  riderId, pilotId, serviceType: 'bike', status: 'completed', quoteId: `q-${Math.random()}`, distanceM: 1000, durationSec: 300,
  pickup: { address: 'Hanamkonda', location: pt }, drop: { address: 'Kazipet', location: pt },
  fareTotalPaise: 10000, pilotNetPaise: 8000, commissionPaise: 2000, paymentMethod: 'cash', createdAt: new Date(), updatedAt: new Date(), ...over,
});

describe('admin: pilot ride history', () => {
  it('returns summary, rider details, filters, and rideCount on the list', async () => {
    const rider = await Rider.create({ ...DONE_PROFILE, phone: '+919000000101' });
    const pilot = await Pilot.create({ phone: '+919000000102', name: 'Ravi' });
    const otherPilot = await Pilot.create({ phone: '+919000000103' });
    await Ride.collection.insertMany([
      ride(rider._id, pilot._id, { createdAt: new Date('2026-01-01'), pilotRating: 4 }),
      ride(rider._id, pilot._id, { createdAt: new Date('2026-02-01'), serviceType: 'auto', status: 'paid', paymentMethod: 'upi', fareTotalPaise: 20000, pilotNetPaise: 16000, commissionPaise: 4000, shakthiRequested: true }),
      ride(rider._id, pilot._id, { createdAt: new Date('2026-03-01'), status: 'cancelled_by_pilot', cancelReasonText: 'Vehicle issue', pilotNetPaise: undefined, commissionPaise: undefined }),
      ride(rider._id, pilot._id, { createdAt: new Date('2026-04-01'), status: 'in_progress' }),
      ride(rider._id, otherPilot._id, {}),
    ]);
    const headers = await adminHeaders();
    const get = (q = '') => app.inject({ method: 'GET', url: `/api/v1/admin/pilots/${pilot._id}/rides${q}`, headers });

    const all = (await get()).json().data;
    expect(all.summary).toMatchObject({
      totalRides: 4, completedRides: 2, cancelledRides: 1, pilotCancelledRides: 1,
      totalFarePaise: 30000, totalPilotEarningsPaise: 24000, totalPlatformFeePaise: 6000,
    });
    expect(new Date(all.summary.lastRideAt).toISOString()).toBe('2026-04-01T00:00:00.000Z');
    expect(all.rides.map((r: { status: string }) => r.status)).toEqual(['in_progress', 'cancelled_by_pilot', 'paid', 'completed']);
    expect(all.rides[3]).toMatchObject({ pilotEarningPaise: 8000, platformFeePaise: 2000, rating: 4, rider: { id: String(rider._id), phone: '+919000000101' } });
    expect(all.rides[2]).toMatchObject({ isShakthi: true, paymentMethod: 'upi' });
    expect(all.rides[1]).toMatchObject({ cancelledBy: 'pilot', cancelReason: 'Vehicle issue' });

    const done = (await get('?status=completed')).json().data;
    expect(done.rides).toHaveLength(2);
    expect(done.summary.totalRides).toBe(4); // totals ignore filters
    expect((await get('?status=cancelled')).json().data.rides).toHaveLength(1);
    expect((await get('?status=active')).json().data.rides).toHaveLength(1);
    expect((await get('?serviceType=auto')).json().data.rides).toHaveLength(1);
    expect((await get('?paymentMethod=upi')).json().data.rides).toHaveLength(1);
    expect((await get('?limit=2&page=2')).json().data.pagination).toEqual({ page: 2, limit: 2, total: 4, totalPages: 2 });
    expect((await get('?limit=51')).statusCode).toBe(400);

    const list = (await app.inject({ method: 'GET', url: '/api/v1/admin/pilots', headers })).json().data.items as Array<{ id: string; rideCount: number }>;
    expect(list.find((p) => p.id === String(pilot._id))!.rideCount).toBe(4);
    expect(list.find((p) => p.id === String(otherPilot._id))!.rideCount).toBe(1);

    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/pilots/000000000000000000000000/rides', headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/pilots/not-an-id/rides', headers })).statusCode).toBe(404);
  });

  it('rejects non-admin callers', async () => {
    const pilot = await Pilot.create({ phone: '+919000000104' });
    const url = `/api/v1/admin/pilots/${pilot._id}/rides`;
    const token = app.jwt.sign({ sub: String(pilot._id), typ: 'pilot' });
    expect((await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
  });
});
