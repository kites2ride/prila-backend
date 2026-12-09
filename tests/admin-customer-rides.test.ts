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
const ride = (riderId: Types.ObjectId, over: Record<string, unknown>) => ({
  riderId, serviceType: 'bike', status: 'completed', quoteId: `q-${Math.random()}`, distanceM: 1000, durationSec: 300,
  pickup: { address: 'Hanamkonda', location: pt }, drop: { address: 'Kazipet', location: pt },
  fareTotalPaise: 10000, fare: { discountPaise: 0 }, paymentMethod: 'cash', createdAt: new Date(), updatedAt: new Date(), ...over,
});

describe('admin: customer ride history', () => {
  it('returns summary, pilot fields, filters, pagination, and rideCount on the list', async () => {
    const rider = await Rider.create({ ...DONE_PROFILE, phone: '+919000000091' });
    const other = await Rider.create({ ...DONE_PROFILE, phone: '+919000000092' });
    const pilot = await Pilot.create({ phone: '+919000000093', name: 'Ravi', vehicleNumber: 'TS01AB1234' });
    await Ride.collection.insertMany([
      ride(rider._id, { createdAt: new Date('2026-01-01'), pilotId: pilot._id, fareTotalPaise: 12000, fare: { discountPaise: 2000 } }),
      ride(rider._id, { createdAt: new Date('2026-02-01'), serviceType: 'auto', status: 'paid', fareTotalPaise: 22000, shakthiRequested: true }),
      ride(rider._id, { createdAt: new Date('2026-03-01'), status: 'cancelled_by_rider', cancelReasonText: 'Changed my mind' }),
      ride(rider._id, { createdAt: new Date('2026-04-01'), status: 'searching' }),
      ride(other._id, {}),
    ]);
    const headers = await adminHeaders();
    const get = (q = '') => app.inject({ method: 'GET', url: `/api/v1/admin/customers/${rider._id}/rides${q}`, headers });

    const all = (await get()).json().data;
    expect(all.summary).toMatchObject({ totalRides: 4, completedRides: 2, cancelledRides: 1, totalPaidPaise: 34000 });
    expect(new Date(all.summary.lastRideAt).toISOString()).toBe('2026-04-01T00:00:00.000Z');
    expect(all.pagination).toEqual({ page: 1, limit: 20, total: 4, totalPages: 1 });
    expect(all.rides.map((r: { status: string }) => r.status)).toEqual(['searching', 'cancelled_by_rider', 'paid', 'completed']);
    const first = all.rides[3];
    expect(first.pilot).toEqual({ id: String(pilot._id), name: 'Ravi', phone: '+919000000093', vehicleNumber: 'TS01AB1234' });
    expect(first.discountPaise).toBe(2000);
    expect(all.rides[0].pilot).toBeNull();
    expect(all.rides[2].isShakthi).toBe(true);
    expect(all.rides[1].cancelReason).toBe('Changed my mind');

    const done = (await get('?status=completed')).json().data;
    expect(done.rides).toHaveLength(2);
    expect(done.summary.totalRides).toBe(4); // totals ignore filters
    expect((await get('?status=cancelled')).json().data.rides).toHaveLength(1);
    expect((await get('?status=active')).json().data.rides).toHaveLength(1);
    const autos = (await get('?serviceType=auto')).json().data;
    expect(autos.rides).toHaveLength(1);
    expect((await get('?limit=2&page=2')).json().data.pagination).toEqual({ page: 2, limit: 2, total: 4, totalPages: 2 });
    expect((await get('?limit=51')).statusCode).toBe(400);

    const list = (await app.inject({ method: 'GET', url: '/api/v1/admin/riders', headers })).json().data.items as Array<{ id: string; rideCount: number }>;
    expect(list.find((r) => r.id === String(rider._id))!.rideCount).toBe(4);
    expect(list.find((r) => r.id === String(other._id))!.rideCount).toBe(1);

    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/customers/000000000000000000000000/rides', headers })).statusCode).toBe(404);
  });

  it('rejects non-admin callers', async () => {
    const rider = await Rider.create({ ...DONE_PROFILE, phone: '+919000000094' });
    const token = app.jwt.sign({ sub: String(rider._id), typ: 'access' });
    const url = `/api/v1/admin/customers/${rider._id}/rides`;
    expect((await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
  });
});
