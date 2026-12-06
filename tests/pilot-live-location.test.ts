import { describe, expect, it } from 'vitest';
import { City } from '../src/modules/app/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { Ride } from '../src/modules/rides/model.js';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';

setupTestApp();

let seq = 0;

async function setup(opts: { online: boolean; status: 'pilot_assigned' | 'in_progress' | 'completed' }) {
  await City.createIndexes(); // $geoNear needs the 2dsphere index the in-memory DB builds lazily
  const city = (await City.findOne({ slug: 'warangal' }).lean())!;
  const pilot = await Pilot.create({
    phone: `93${String(10_000_000 + seq++).slice(1)}`,
    name: 'Pilot', vehicleType: 'bike', vehicleNumber: `TS09AB${1000 + seq}`,
    kycStatus: 'approved', status: 'active', cityId: city._id, online: opts.online,
  });
  const rider = await Rider.create({ ...DONE_PROFILE, phone: `92${String(10_000_000 + seq++).slice(1)}`, name: 'Rider' });
  const ride = await Ride.create({
    status: opts.status, riderId: rider._id, pilotId: pilot._id, cityId: city._id,
    serviceType: 'bike', quoteId: `qlive${seq}`,
    pickup: { name: 'A', location: { type: 'Point', coordinates: [79.51, 17.97] } },
    drop: { name: 'B', location: { type: 'Point', coordinates: [79.59, 17.97] } },
    distanceM: 9000, durationSec: 1500,
  });
  const token = app.jwt.sign({ sub: String(pilot._id), typ: 'pilot' });
  return { ride, token };
}

function ping(token: string, lat: number, lng: number, headingDeg?: number) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/pilot/location',
    headers: { authorization: `Bearer ${token}` },
    payload: { lat, lng, ...(headingDeg !== undefined ? { headingDeg } : {}) },
  });
}

describe('pilot live location → rider ride view', () => {
  it('an online pilot ping updates the active ride position and heading', async () => {
    const { ride, token } = await setup({ online: true, status: 'pilot_assigned' });
    expect((await ping(token, 17.9701, 79.5102, 90)).statusCode).toBe(200);
    const doc = await Ride.findById(ride._id).lean();
    expect(doc?.lastPilotLocation?.coordinates).toEqual([79.5102, 17.9701]);
    expect(doc?.lastPilotHeading).toBe(90);
  });

  it('keeps updating the rider while the pilot is toggled offline mid-ride', async () => {
    const { ride, token } = await setup({ online: false, status: 'in_progress' });
    await ping(token, 17.9711, 79.5112, 45);
    const doc = await Ride.findById(ride._id).lean();
    expect(doc?.lastPilotLocation?.coordinates).toEqual([79.5112, 17.9711]);
    expect(doc?.lastPilotHeading).toBe(45);
  });

  it('does not touch a finished ride', async () => {
    const { ride, token } = await setup({ online: true, status: 'completed' });
    await ping(token, 17.98, 79.52, 10);
    const doc = await Ride.findById(ride._id).lean();
    expect(doc?.lastPilotLocation).toBeFalsy();
  });
});
