import { describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { app, setupTestApp } from './helpers.js';
import { Rider, RefreshToken } from '../src/modules/auth/model.js';
import { Ride } from '../src/modules/rides/model.js';
import { SupportTicket } from '../src/modules/support/model.js';
import { DeviceToken } from '../src/modules/push/model.js';

setupTestApp();

const API = '/api/v1';

async function login(phone = '9876500123') {
  const r = await app.inject({ method: 'POST', url: `${API}/auth/otp/request`, payload: { phone, app: 'customer' } });
  const code = r.json().data.debugCode as string;
  const v = await app.inject({ method: 'POST', url: `${API}/auth/otp/verify`, payload: { phone, app: 'customer', code } });
  const d = v.json().data as { accessToken: string; refreshToken: string };
  const sub = (app.jwt.decode(d.accessToken) as { sub: string }).sub;
  return { ...d, riderId: sub, h: { authorization: `Bearer ${d.accessToken}` } };
}

function mkRide(riderId: string, status: 'completed' | 'in_progress') {
  return Ride.create({
    status, riderId, cityId: new Types.ObjectId(), serviceType: 'bike', quoteId: `q${Math.random()}`,
    pickup: { name: 'A', location: { type: 'Point', coordinates: [79.5, 17.9] } },
    drop: { name: 'B', location: { type: 'Point', coordinates: [79.6, 17.97] } },
    distanceM: 1000, durationSec: 300,
  });
}

describe('rider support tickets', () => {
  it('requires rider auth', async () => {
    expect((await app.inject({ method: 'GET', url: `${API}/rider/support/tickets` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `${API}/rider/support/tickets`, payload: {} })).statusCode).toBe(401);
  });

  it('creates (201) and lists newest first, scoped to the rider', async () => {
    const a = await login('9876500123');
    const b = await login('9876500124');
    const first = await app.inject({
      method: 'POST', url: `${API}/rider/support/tickets`, headers: a.h,
      payload: { category: 'RIDE_FARE', subject: 'Overcharged', message: 'Fare was higher than shown' },
    });
    expect(first.statusCode).toBe(201);
    const t = first.json();
    expect(t.ok).toBe(true);
    expect(t.data.ticketCode).toMatch(/^TKT-[A-Z0-9]{6}$/);
    expect(t.data).toMatchObject({ category: 'RIDE_FARE', subject: 'Overcharged', rideId: null, status: 'open', adminReply: null });
    expect(Object.keys(t.data).sort()).toEqual(
      ['adminReply', 'category', 'createdAt', 'id', 'message', 'rideId', 'status', 'subject', 'ticketCode', 'updatedAt'],
    );
    await new Promise((r) => setTimeout(r, 5));
    const ride = await mkRide(a.riderId, 'completed');
    const second = await app.inject({
      method: 'POST', url: `${API}/rider/support/tickets`, headers: a.h,
      payload: { category: 'SAFETY', subject: 'Rash driving', message: 'x', rideId: String(ride._id) },
    });
    expect(second.statusCode).toBe(201);
    expect(second.json().data.rideId).toBe(String(ride._id));
    await app.inject({
      method: 'POST', url: `${API}/rider/support/tickets`, headers: b.h,
      payload: { category: 'OTHER', subject: 'Other rider', message: 'hi' },
    });

    const list = await app.inject({ method: 'GET', url: `${API}/rider/support/tickets`, headers: a.h });
    expect(list.statusCode).toBe(200);
    const items = list.json().data.items as Array<{ subject: string }>;
    expect(items.map((i) => i.subject)).toEqual(['Rash driving', 'Overcharged']);
  });

  it('validates input and rejects someone else\'s ride', async () => {
    const a = await login();
    const b = await login('9876500124');
    const post = (payload: unknown) => app.inject({ method: 'POST', url: `${API}/rider/support/tickets`, headers: a.h, payload: payload as object });
    const base = { category: 'OTHER', subject: 's', message: 'm' };
    for (const bad of [
      { ...base, category: 'NOPE' },
      { ...base, subject: '' },
      { ...base, subject: 'x'.repeat(121) },
      { ...base, message: '   ' },
      { ...base, message: 'x'.repeat(1001) },
      { ...base, rideId: 'abc' },
    ]) {
      const res = await post(bad);
      expect(res.statusCode, JSON.stringify(bad).slice(0, 60)).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
    const theirs = await mkRide(b.riderId, 'completed');
    const res = await post({ ...base, rideId: String(theirs._id) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID_RIDE');
    expect(await SupportTicket.countDocuments({})).toBe(0);
  });
});

describe('DELETE /rider/account', () => {
  it('requires rider auth', async () => {
    expect((await app.inject({ method: 'DELETE', url: `${API}/rider/account` })).statusCode).toBe(401);
  });

  it('409 ACTIVE_RIDE_IN_PROGRESS while a ride is live, and nothing is touched', async () => {
    const a = await login();
    await Rider.updateOne({ _id: a.riderId }, { $set: { name: 'Keep Me' } });
    await mkRide(a.riderId, 'in_progress');
    const res = await app.inject({ method: 'DELETE', url: `${API}/rider/account`, headers: a.h });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ ok: false, error: { code: 'ACTIVE_RIDE_IN_PROGRESS' } });
    const r = await Rider.findById(a.riderId).lean();
    expect(r?.isDeleted).toBe(false);
    expect(r?.name).toBe('Keep Me');
  });

  it('anonymises, keeps rides, kills sessions and blocks login', async () => {
    const a = await login();
    await Rider.updateOne({ _id: a.riderId }, {
      $set: {
        name: 'Real Name',
        savedPlaces: [{ label: 'home', name: 'Home', address: 'x', location: { type: 'Point', coordinates: [79.5, 17.9] } }],
        devices: [{ platform: 'android', pushToken: 'tok1' }],
      },
    });
    await DeviceToken.create({ userId: a.riderId, role: 'customer', token: 'tok1', platform: 'android' });
    const done = await mkRide(a.riderId, 'completed');

    const res = await app.inject({ method: 'DELETE', url: `${API}/rider/account`, headers: a.h });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      data: { deleted: true, canRequestRestore: true, restoreLimitReached: false, supportEmail: 'support@prila.in' },
    });

    const r = await Rider.findById(a.riderId).lean();
    expect(r).toMatchObject({ isDeleted: true, status: 'deleted', savedPlaces: [], devices: [] });
    expect(r?.deletedAt).toBeInstanceOf(Date);
    expect(r?.name).toBeUndefined();
    expect(r?.phone).toBe(`deleted:${a.riderId}`);
    expect(await Ride.countDocuments({ _id: done._id, riderId: a.riderId })).toBe(1);
    expect(await DeviceToken.countDocuments({ userId: a.riderId })).toBe(0);
    expect(await RefreshToken.countDocuments({ userId: a.riderId, revokedAt: { $exists: false } })).toBe(0);

    // Old access token and refresh token are dead.
    expect((await app.inject({ method: 'GET', url: `${API}/rider/me`, headers: a.h })).statusCode).toBe(401);
    const refresh = await app.inject({ method: 'POST', url: `${API}/auth/refresh`, payload: { refreshToken: a.refreshToken } });
    expect(refresh.statusCode).toBe(401);
    // Deleting twice is rejected.
    expect((await app.inject({ method: 'DELETE', url: `${API}/rider/account`, headers: a.h })).statusCode).toBe(401);

    // The same phone can NOT sign up again: verify returns 403 ACCOUNT_DELETED (see tests/account-restore.test.ts).
    const r2 = await app.inject({ method: 'POST', url: `${API}/auth/otp/request`, payload: { phone: '9876500123', app: 'customer' } });
    const v2 = await app.inject({
      method: 'POST', url: `${API}/auth/otp/verify`,
      payload: { phone: '9876500123', app: 'customer', code: r2.json().data.debugCode },
    });
    expect(v2.statusCode).toBe(403);
    expect(v2.json().error.code).toBe('ACCOUNT_DELETED');
  });
});
