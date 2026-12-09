import { describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { Ride } from '../src/modules/rides/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';

setupTestApp();

const pt = { type: 'Point', coordinates: [79.59, 17.97] };
const ride = (riderId: Types.ObjectId, over: Record<string, unknown>) => ({
  riderId, serviceType: 'bike', status: 'completed', quoteId: `q-${Math.random()}`, distanceM: 1000, durationSec: 300,
  pickup: { name: 'Hanamkonda', address: 'Hanamkonda, Warangal', location: pt },
  drop: { name: 'Kazipet', address: 'Kazipet, Warangal', location: pt },
  fareTotalPaise: 3500, fare: { discountPaise: 0 }, paymentMethod: 'cash', createdAt: new Date(), updatedAt: new Date(), ...over,
});

describe('admin: ride detail', () => {
  it('populates rider and pilot, and pilot is null when unassigned', async () => {
    const rider = await Rider.create({ ...DONE_PROFILE, phone: '+919000000101' });
    const pilot = await Pilot.create({ phone: '+919000000102', name: 'Ravi', vehicleType: 'bike', vehicleNumber: 'TS01AB1234' });
    const login = await app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' } });
    const headers = { authorization: `Bearer ${login.json().data.accessToken as string}` };
    const res = await Ride.collection.insertMany([
      ride(rider._id, { pilotId: pilot._id }),
      ride(rider._id, { status: 'no_pilot_found' }),
    ]);
    const get = async (id: unknown) =>
      (await app.inject({ method: 'GET', url: `/api/v1/admin/rides/${String(id)}`, headers })).json().data;

    const a = await get(res.insertedIds[0]);
    expect(a.riderId).toBe(String(rider._id));
    expect(a.rider).toEqual({ id: String(rider._id), name: rider.name ?? null, phone: '+919000000101' });
    expect(a.pilot).toEqual({
      id: String(pilot._id), name: 'Ravi', phone: '+919000000102', vehicleType: 'bike', vehicleNumber: 'TS01AB1234',
    });
    expect(a.pickup.address).toBe('Hanamkonda, Warangal');
    expect(a.paymentMethod).toBe('cash');

    const b = await get(res.insertedIds[1]);
    expect(b.pilot).toBeNull();
    expect(b.pilotId).toBeNull();
    expect(b.rider.phone).toBe('+919000000101');
  });
});
