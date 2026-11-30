import { describe, expect, it } from 'vitest';
import { app, setupTestApp } from './helpers.js';
import { Rider } from '../src/modules/auth/model.js';
import { isRiderEligibleForStudentCoupon } from '../src/modules/auth/age.js';

setupTestApp();

async function login(phone = '9876511111') {
  const r = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/request', payload: { phone, app: 'customer' } });
  const code = r.json().data.debugCode as string;
  const v = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/verify', payload: { phone, app: 'customer', code } });
  return v.json().data.accessToken as string;
}

async function adminToken() {
  const r = await app.inject({
    method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' },
  });
  return r.json().data.accessToken as string;
}

async function riderIdOf(token: string) {
  const me = await app.inject({ method: 'GET', url: '/api/v1/rider/me', headers: { authorization: `Bearer ${token}` } });
  return me.json().data.id as string;
}

const submit = (token: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/api/v1/rider/student-verification', headers: { authorization: `Bearer ${token}` }, payload });

describe('student eligibility helper', () => {
  const now = new Date('2026-06-01T00:00:00Z');
  it('needs approved + unexpired', () => {
    expect(isRiderEligibleForStudentCoupon({ studentStatus: 'approved', studentVerifiedUntil: new Date('2027-01-01') }, now)).toBe(true);
    expect(isRiderEligibleForStudentCoupon({ studentStatus: 'approved', studentVerifiedUntil: new Date('2026-05-01') }, now)).toBe(false);
    expect(isRiderEligibleForStudentCoupon({ studentStatus: 'pending', studentVerifiedUntil: new Date('2027-01-01') }, now)).toBe(false);
    expect(isRiderEligibleForStudentCoupon(null, now)).toBe(false);
  });
});

describe('student verification flow', () => {
  it('submit → duplicate blocked → reject → resubmit → approve', async () => {
    const phone = '9876511111';
    const token = await login(phone);
    const id = await riderIdOf(token);
    const front = `student/${id}/a.jpg`;
    const back = `student/${id}/b.jpg`;

    expect((await submit(token, { collegeName: 'ab', frontKey: front, backKey: back })).statusCode).toBe(400);
    expect((await submit(token, { collegeName: 'Kakatiya Govt College', frontKey: 'student/other/a.jpg', backKey: back })).statusCode).toBe(400);

    const ok = await submit(token, { collegeName: 'Kakatiya Govt College', frontKey: front, backKey: back });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.studentStatus).toBe('pending');

    const dup = await submit(token, { collegeName: 'Kakatiya Govt College', frontKey: front, backKey: back });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.message).toBe('Your Student ID is already under review.');

    const admin = { authorization: `Bearer ${await adminToken()}` };
    const list = await app.inject({ method: 'GET', url: '/api/v1/admin/kyc/students', headers: admin });
    expect(list.statusCode).toBe(200);
    expect(list.json().data.items[0]).toMatchObject({ riderId: id, studentCollegeName: 'Kakatiya Govt College' });
    expect(list.json().data.pending).toBe(1);

    const review = (payload: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: `/api/v1/admin/kyc/students/${id}/review`, headers: admin, payload });

    expect((await review({ action: 'reject' })).statusCode).toBe(400);
    expect((await review({ action: 'reject', rejectionReason: 'Image is blurry or glare' })).statusCode).toBe(200);
    const me1 = await app.inject({ method: 'GET', url: '/api/v1/rider/me', headers: { authorization: `Bearer ${token}` } });
    expect(me1.json().data).toMatchObject({ studentStatus: 'rejected', studentRejectionReason: 'Image is blurry or glare', isStudentEligible: false });

    expect((await review({ action: 'approve' })).statusCode).toBe(409); // no longer pending

    expect((await submit(token, { collegeName: 'Kakatiya Govt College', frontKey: front, backKey: back })).statusCode).toBe(200);
    const approved = await review({ action: 'approve' });
    expect(approved.statusCode).toBe(200);
    const me2 = await app.inject({ method: 'GET', url: '/api/v1/rider/me', headers: { authorization: `Bearer ${token}` } });
    expect(me2.json().data).toMatchObject({ studentStatus: 'approved', isStudentEligible: true, studentRejectionReason: null });

    const days = ((await Rider.findById(id).lean())!.studentVerifiedUntil!.getTime() - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(365);
    expect((await submit(token, { collegeName: 'Kakatiya Govt College', frontKey: front, backKey: back })).statusCode).toBe(409);

    // Expired → ineligible and may re-verify.
    await Rider.updateOne({ _id: id }, { $set: { studentVerifiedUntil: new Date(Date.now() - 1000) } });
    const me3 = await app.inject({ method: 'GET', url: '/api/v1/rider/me', headers: { authorization: `Bearer ${token}` } });
    expect(me3.json().data).toMatchObject({ isStudentEligible: false, studentStatus: 'expired' });
    expect((await submit(token, { collegeName: 'Kakatiya Govt College', frontKey: front, backKey: back })).statusCode).toBe(200);
  });
});
