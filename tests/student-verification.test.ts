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

describe('bulk approve', () => {
  const bulk = (admin: Record<string, string>, payload: unknown) =>
    app.inject({ method: 'POST', url: '/api/v1/admin/kyc/students/bulk-approve', headers: admin, payload: payload as never });

  async function seed(n: number) {
    const base = new Date('2026-01-01T00:00:00Z');
    const docs = await Rider.insertMany(
      Array.from({ length: n }, (_, i) => ({
        phone: `98000${String(i).padStart(5, '0')}`,
        studentStatus: 'pending',
        studentSubmittedAt: new Date(base.getTime() + i * 1000),
      })),
    );
    return docs.map((d) => String(d._id));
  }

  it('selected: approves pending, skips already approved/rejected', async () => {
    const admin = { authorization: `Bearer ${await adminToken()}` };
    const ids = await seed(3);
    await Rider.updateOne({ _id: ids[1] }, { $set: { studentStatus: 'approved' } });
    await Rider.updateOne({ _id: ids[2] }, { $set: { studentStatus: 'rejected' } });
    const r = await bulk(admin, { mode: 'selected', ids });
    expect(r.statusCode).toBe(200);
    expect(r.json().data).toEqual({ approvedCount: 1, skippedCount: 2 });
    const a = await Rider.findById(ids[0]).lean();
    expect(a).toMatchObject({ studentStatus: 'approved', studentVerified: true });
    expect(Math.round((a!.studentVerifiedUntil!.getTime() - Date.now()) / 86_400_000)).toBe(365);
    expect((await Rider.findById(ids[2]).lean())!.studentStatus).toBe('rejected');
  });

  it('all_pending: honours before and ignores non-pending', async () => {
    const admin = { authorization: `Bearer ${await adminToken()}` };
    const ids = await seed(4); // submitted at +0s..+3s
    await Rider.updateOne({ _id: ids[0] }, { $set: { studentStatus: 'rejected' } });
    const r = await bulk(admin, { mode: 'all_pending', before: new Date('2026-01-01T00:00:01Z').toISOString() });
    expect(r.json().data).toEqual({ approvedCount: 1, skippedCount: 0 }); // only ids[1]
    expect((await Rider.findById(ids[1]).lean())!.studentStatus).toBe('approved');
    expect((await Rider.findById(ids[2]).lean())!.studentStatus).toBe('pending');
    const all = await bulk(admin, { mode: 'all_pending' });
    expect(all.json().data.approvedCount).toBe(2);
    expect((await Rider.findById(ids[0]).lean())!.studentStatus).toBe('rejected');
  });

  it('all_pending: approves the 100 longest-waiting per call, the rest stay pending', async () => {
    const admin = { authorization: `Bearer ${await adminToken()}` };
    const ids = await seed(103);
    expect((await bulk(admin, { mode: 'all_pending' })).json().data).toEqual({ approvedCount: 100, skippedCount: 0 });
    const left = await Rider.find({ studentStatus: 'pending' }).sort({ studentSubmittedAt: 1 }).select('_id').lean();
    expect(left.map((r) => String(r._id))).toEqual(ids.slice(100)); // the newest three
    expect((await bulk(admin, { mode: 'all_pending' })).json().data).toEqual({ approvedCount: 3, skippedCount: 0 });
  });

  it('invalid payloads return 400, never 500', async () => {
    const admin = { authorization: `Bearer ${await adminToken()}` };
    for (const p of [
      {}, { mode: 'nope' }, { mode: 'selected' }, { mode: 'selected', ids: [] },
      { mode: 'selected', ids: ['xyz'] },
      { mode: 'selected', ids: Array.from({ length: 101 }, () => 'a'.repeat(24)) },
      { mode: 'all_pending', before: 'not-a-date' },
    ]) {
      expect((await bulk(admin, p)).statusCode).toBe(400);
    }
    expect((await app.inject({ method: 'POST', url: '/api/v1/admin/kyc/students/bulk-approve', payload: { mode: 'all_pending' } })).statusCode).toBe(401);
  });
});
