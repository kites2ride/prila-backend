import { describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { app, setupTestApp } from './helpers.js';
import { RefreshToken, Rider } from '../src/modules/auth/model.js';
import { PhoneHistory, hashPhone } from '../src/modules/auth/phoneHistory.js';
import { AdminAuditLog } from '../src/modules/app/model.js';
import { Ride } from '../src/modules/rides/model.js';

setupTestApp();

const API = '/api/v1';
const PHONE = '9876511122';
const E164 = `+91${PHONE}`;

async function verify(phone = PHONE) {
  const r = await app.inject({ method: 'POST', url: `${API}/auth/otp/request`, payload: { phone, app: 'customer' } });
  expect(r.statusCode).toBe(200); // requestOtp never reveals deletion (no enumeration)
  return app.inject({ method: 'POST', url: `${API}/auth/otp/verify`, payload: { phone, app: 'customer', code: r.json().data.debugCode } });
}

async function login(phone = PHONE) {
  const v = await verify(phone);
  expect(v.statusCode).toBe(200);
  const d = v.json().data as { accessToken: string; refreshToken: string };
  const riderId = (app.jwt.decode(d.accessToken) as { sub: string }).sub;
  return { riderId, h: { authorization: `Bearer ${d.accessToken}` } };
}

async function adminH() {
  const res = await app.inject({ method: 'POST', url: `${API}/admin/login`, payload: { email: 'ops@prila.local', password: 'adminpass' } });
  return { authorization: `Bearer ${res.json().data.accessToken as string}` };
}

function del(h: Record<string, string>) {
  return app.inject({ method: 'DELETE', url: `${API}/rider/account`, headers: h });
}

function completedRide(riderId: string) {
  return Ride.create({
    status: 'completed', riderId, cityId: new Types.ObjectId(), serviceType: 'bike', quoteId: `q${Math.random()}`,
    pickup: { name: 'A', location: { type: 'Point', coordinates: [79.5, 17.9] } },
    drop: { name: 'B', location: { type: 'Point', coordinates: [79.6, 17.97] } },
    distanceM: 1000, durationSec: 300,
  });
}

describe('deleted-account lockout + one-time admin restore', () => {
  it('full lifecycle: delete -> locked -> restore once -> delete again -> permanent', async () => {
    const admin = await adminH();
    const first = await login();
    expect((await app.inject({ method: 'GET', url: `${API}/rider/me`, headers: first.h })).json().data.accountRestoreUsed).toBe(false);
    await Rider.updateOne({ _id: first.riderId }, { $set: { referredByCode: 'PRCABCDE' } });
    await completedRide(first.riderId);

    // 1st deletion: restore still possible.
    const d1 = await del(first.h);
    expect(d1.statusCode).toBe(200);
    expect(d1.json().data).toEqual({ deleted: true, canRequestRestore: true, restoreLimitReached: false, supportEmail: 'support@prila.in' });

    // Keyed history: no raw phone stored anywhere in the record.
    const h1 = await PhoneHistory.findOne({ phoneHash: hashPhone(E164) }).lean();
    expect(h1).toMatchObject({ accountStatus: 'deleted', restoreCount: 0, usedFirstRidePromo: true, usedReferral: true });
    expect(JSON.stringify(h1)).not.toContain(PHONE);

    // verifyOtp: 403 ACCOUNT_DELETED, no tokens, no new account.
    const ridersBefore = await Rider.countDocuments({});
    const tokensBefore = await RefreshToken.countDocuments({});
    const v1 = await verify();
    expect(v1.statusCode).toBe(403);
    expect(v1.json()).toEqual({
      ok: false,
      error: {
        code: 'ACCOUNT_DELETED',
        message: expect.any(String),
        details: { canRequestRestore: true, restoreLimitReached: false, supportEmail: 'support@prila.in' },
      },
    });
    expect(v1.json().data).toBeUndefined();
    expect(await Rider.countDocuments({})).toBe(ridersBefore);
    expect(await RefreshToken.countDocuments({})).toBe(tokensBefore);

    // Admin lookup shows 0 / 1.
    const look = await app.inject({ method: 'POST', url: `${API}/admin/riders/deleted-lookup`, headers: admin, payload: { phone: `+91 ${PHONE}` } });
    expect(look.statusCode).toBe(200);
    expect(look.json().data).toMatchObject({ found: true, accountStatus: 'deleted', restoreCount: 0, maxRestores: 1, canRestore: true, riderId: first.riderId });

    // Admin restore succeeds once.
    const r1 = await app.inject({ method: 'POST', url: `${API}/admin/riders/restore`, headers: admin, payload: { phone: PHONE } });
    expect(r1.statusCode).toBe(200);
    expect(r1.json().data).toMatchObject({ accountStatus: 'active', restoreCount: 1, restoreLimitReached: true, canRestore: false, riderReactivated: true, restoredByAdminId: 'ops@prila.local' });
    const h2 = await PhoneHistory.findOne({ phoneHash: hashPhone(E164) }).lean();
    expect(h2).toMatchObject({ accountStatus: 'active', restoreCount: 1, usedFirstRidePromo: true, usedReferral: true });
    expect(h2?.restoredAt).toBeInstanceOf(Date);

    // Audited, without the raw phone.
    const audit = await AdminAuditLog.findOne({ action: 'rider.restore' }).lean();
    expect(audit).toMatchObject({ actor: 'ops@prila.local', key: 'rider' });
    expect(JSON.stringify(audit)).not.toContain(PHONE);

    // The user logs in again, into the SAME account (rides intact).
    const back = await login();
    expect(back.riderId).toBe(first.riderId);
    const me = await app.inject({ method: 'GET', url: `${API}/rider/me`, headers: back.h });
    expect(me.statusCode).toBe(200);
    expect(me.json().data.accountRestoreUsed).toBe(true);
    expect(await Ride.countDocuments({ riderId: first.riderId })).toBe(1);

    // 2nd deletion: permanent. Flags still used, restoreCount kept.
    const d2 = await del(back.h);
    expect(d2.statusCode).toBe(200);
    expect(d2.json().data).toMatchObject({ deleted: true, canRequestRestore: false, restoreLimitReached: true });
    const h3 = await PhoneHistory.findOne({ phoneHash: hashPhone(E164) }).lean();
    expect(h3).toMatchObject({ accountStatus: 'deleted', restoreCount: 1, usedFirstRidePromo: true, usedReferral: true });

    const v2 = await verify();
    expect(v2.statusCode).toBe(403);
    expect(v2.json().error).toMatchObject({ code: 'ACCOUNT_DELETED', details: { canRequestRestore: false, restoreLimitReached: true } });

    // 2nd restore: 409 RESTORE_LIMIT_REACHED, nothing changes.
    const r2 = await app.inject({ method: 'POST', url: `${API}/admin/riders/restore`, headers: admin, payload: { phone: PHONE } });
    expect(r2.statusCode).toBe(409);
    expect(r2.json().error.code).toBe('RESTORE_LIMIT_REACHED');
    expect(await PhoneHistory.findOne({ phoneHash: hashPhone(E164) }).lean()).toMatchObject({ accountStatus: 'deleted', restoreCount: 1 });
    const look2 = await app.inject({ method: 'POST', url: `${API}/admin/riders/deleted-lookup`, headers: admin, payload: { phone: PHONE } });
    expect(look2.json().data).toMatchObject({ restoreCount: 1, restoreLimitReached: true, canRestore: false });
  });

  it('restore by riderId re-attaches the number at the next OTP login', async () => {
    const admin = await adminH();
    const a = await login();
    await del(a.h);
    const r = await app.inject({ method: 'POST', url: `${API}/admin/riders/restore`, headers: admin, payload: { riderId: a.riderId } });
    expect(r.statusCode).toBe(200);
    expect((await Rider.findById(a.riderId).lean())?.phone).toBe(`deleted:${a.riderId}`);
    const back = await login();
    expect(back.riderId).toBe(a.riderId);
    expect((await Rider.findById(a.riderId).lean())?.phone).toBe(E164);
  });

  it('parallel restores of the same account succeed exactly once', async () => {
    const admin = await adminH();
    const a = await login();
    await del(a.h);
    const res = await Promise.all(
      [1, 2, 3].map(() => app.inject({ method: 'POST', url: `${API}/admin/riders/restore`, headers: admin, payload: { phone: PHONE } })),
    );
    expect(res.map((x) => x.statusCode).sort()).toEqual([200, 409, 409]);
    expect((await PhoneHistory.findOne({ phoneHash: hashPhone(E164) }).lean())?.restoreCount).toBe(1);
  });

  it('admin endpoints: auth, validation, unknown phone, not-deleted', async () => {
    expect((await app.inject({ method: 'POST', url: `${API}/admin/riders/restore`, payload: { phone: PHONE } })).statusCode).toBe(401);
    const a = await login();
    expect((await app.inject({ method: 'POST', url: `${API}/admin/riders/restore`, headers: a.h, payload: { phone: PHONE } })).statusCode).toBeGreaterThanOrEqual(401);
    const admin = await adminH();
    expect((await app.inject({ method: 'POST', url: `${API}/admin/riders/restore`, headers: admin, payload: { phone: '12345' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `${API}/admin/riders/restore`, headers: admin, payload: {} })).statusCode).toBe(400);
    const unknown = await app.inject({ method: 'POST', url: `${API}/admin/riders/deleted-lookup`, headers: admin, payload: { phone: '9000000001' } });
    expect(unknown.json().data).toEqual({ found: false });
    expect((await app.inject({ method: 'POST', url: `${API}/admin/riders/restore`, headers: admin, payload: { phone: '9000000001' } })).statusCode).toBe(404);
    // A record that is active (restored, not deleted again) cannot be "restored".
    await PhoneHistory.create({ phoneHash: hashPhone('+919000000002'), accountStatus: 'active', restoreCount: 0 });
    const notDel = await app.inject({ method: 'POST', url: `${API}/admin/riders/restore`, headers: admin, payload: { phone: '9000000002' } });
    expect(notDel.statusCode).toBe(409);
    expect(notDel.json().error.code).toBe('ACCOUNT_NOT_DELETED');
  });

  it('pilot login with the same number is unaffected by a customer deletion', async () => {
    const a = await login();
    await del(a.h);
    const r = await app.inject({ method: 'POST', url: `${API}/auth/otp/request`, payload: { phone: PHONE, app: 'pilot' } });
    const v = await app.inject({ method: 'POST', url: `${API}/auth/otp/verify`, payload: { phone: PHONE, app: 'pilot', code: r.json().data.debugCode } });
    expect(v.statusCode).toBe(200);
  });
});
