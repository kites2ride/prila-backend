import { beforeAll, describe, expect, it } from 'vitest';
import { setupTestApp } from '../helpers.js';
import { Pilot, RefreshToken, Rider } from '../../src/modules/auth/model.js';
import { AdminAuditLog } from '../../src/modules/app/model.js';
import { LedgerEntry, PayoutRequest, PilotWallet } from '../../src/modules/ledger/model.js';
import { adminToken, api, login, saveUpi, seedRide, withDummyR2 } from './util.js';

setupTestApp();
beforeAll(async () => {
  await PayoutRequest.createIndexes();
});

describe('16. regression probes for the Batch 1 fixes', () => {
  it('rider gender: same value is accepted, a change is 403, admin/support can change it (audited), rider cannot', async () => {
    const r = await login('customer', '9800000001'); // male
    expect((await api('PATCH', '/rider/profile', { token: r.access, body: { gender: 'male' } })).status).toBe(200);
    const flip = await api('PATCH', '/rider/profile', { token: r.access, body: { gender: 'female' } });
    expect(flip.status).toBe(403);
    expect(flip.body.error.code).toBe('GENDER_LOCKED');
    expect((await Rider.findById(r.id).lean())!.gender).toBe('male');

    expect((await api('PATCH', `/admin/riders/${r.id}/gender`, { token: r.access, body: { gender: 'female', reason: 'self' } })).status).toBe(403);
    const admin = await adminToken();
    const res = await api('PATCH', `/admin/riders/${r.id}/gender`, { token: admin, body: { gender: 'female', reason: 'verified via support' } });
    expect(res.status).toBe(200);
    expect((await Rider.findById(r.id).lean())!.gender).toBe('female');
    expect(await AdminAuditLog.countDocuments({ action: 'rider.gender_set' })).toBe(1);
  });

  it('a first-time gender can still be set by a rider with no gender yet', async () => {
    const r = await login('customer', '9800000002');
    await Rider.updateOne({ _id: r.id }, { $set: { gender: 'unspecified' } });
    expect((await api('PATCH', '/rider/profile', { token: r.access, body: { gender: 'female' } })).status).toBe(200);
  });

  it('admin suspend takes effect immediately: access token 403, refresh 403, refresh tokens revoked', async () => {
    const p = await login('pilot', '9800000003');
    expect((await api('GET', '/pilot/wallet', { token: p.access })).status).toBe(200); // warms the guard cache
    const admin = await adminToken();
    expect((await api('POST', `/admin/pilots/${p.id}/suspend`, { token: admin, body: { reason: 'test suspension' } })).status).toBe(200);
    expect((await api('GET', '/pilot/wallet', { token: p.access })).status).toBe(403);
    expect((await api('POST', '/auth/refresh', { body: { refreshToken: p.refresh } })).status).toBe(401); // revoked
    expect(await RefreshToken.countDocuments({ userId: p.id as never, revokedAt: { $exists: false } })).toBe(0);
  });

  it('a refresh token is rejected on pilot, upload and admin-free routes too', async () => {
    const p = await login('pilot', '9800000004');
    expect((await api('GET', '/pilot/wallet', { token: p.refresh })).status).toBe(401);
    expect((await api('POST', '/uploads/presign', { token: p.refresh, body: { folder: 'kyc', contentType: 'image/jpeg' } })).status).toBe(401);
    expect((await api('POST', '/analytics/events', { token: p.refresh, body: {} })).status).toBe(401);
  });

  it('parallel refresh of the same token: only ONE new session comes out of it', async () => {
    const r = await login('customer', '9800000005');
    const res = await Promise.all(Array.from({ length: 6 }, () => api('POST', '/auth/refresh', { body: { refreshToken: r.refresh } })));
    const ok = res.filter((x) => x.status === 200);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    const jti = (t: string) => JSON.parse(Buffer.from(t.split('.')[1]!, 'base64url').toString()).jti as string;
    expect(new Set(ok.map((x) => jti(x.body.data.refreshToken))).size).toBe(1);
    expect(await RefreshToken.countDocuments({ userId: r.id as never, revokedAt: { $exists: false } })).toBe(1);
  });

  it('OTP request cap: the 6th code request for one phone within the hour is 429 OTP_REQUEST_LIMIT', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await api('POST', '/auth/otp/request', { body: { phone: '9800000006', app: 'customer' } })).status);
    expect(codes.slice(0, 5).every((c) => c === 200)).toBe(true);
    expect(codes.slice(5)).toEqual([429, 429]);
  });

  it('OTP: a correct code works once; the attempt budget is atomic and capped at 5 even in parallel', async () => {
    const r = await api('POST', '/auth/otp/request', { body: { phone: '9800000007', app: 'customer' } });
    const real = r.body.data.debugCode as string;
    const wrong = Array.from({ length: 30 }, (_, i) => String(1000 + i)).filter((c) => c !== real);
    const results = await Promise.all(wrong.map((code) => api('POST', '/auth/otp/verify', { body: { phone: '9800000007', app: 'customer', code } })));
    expect(results.filter((x) => x.status === 400)).toHaveLength(5);
    expect(results.filter((x) => x.status === 429).length).toBe(wrong.length - 5);
    const late = await api('POST', '/auth/otp/verify', { body: { phone: '9800000007', app: 'customer', code: real } });
    expect(late.status).toBe(429);
  });

  it('payout: parallel "pay" of one payout debits the wallet exactly once', async () => {
    const p = await login('pilot', '9800000008');
    await saveUpi(p.access);
    await PilotWallet.create({ pilotId: p.id, balancePaise: 5000, duesPaise: 0 } as never);
    const pr = await api('POST', '/pilot/payouts', { token: p.access, body: { amountPaise: 5000 } });
    expect(pr.status).toBe(200);
    const admin = await adminToken();
    const res = await Promise.all(Array.from({ length: 6 }, () => api('POST', `/admin/payouts/${pr.body.data.id}/process`, { token: admin, body: { action: 'pay', paymentRef: 'UTR1234567' } })));
    expect(res.filter((x) => x.status === 200)).toHaveLength(1);
    expect((await PilotWallet.findOne({ pilotId: p.id as never }).lean())!.balancePaise).toBe(0);
    expect(await LedgerEntry.countDocuments({ type: 'payout', pilotId: p.id as never })).toBe(1);
    // a new payout can be requested once the previous one is paid (open flag cleared)
    await PilotWallet.updateOne({ pilotId: p.id as never }, { $set: { balancePaise: 3000 } });
    expect((await api('POST', '/pilot/payouts', { token: p.access, body: { amountPaise: 3000 } })).status).toBe(200);
  });

  it('payout: pay is refused when the balance is too low, and reject frees the pilot to request again', async () => {
    const p = await login('pilot', '9800000009');
    await saveUpi(p.access);
    await PilotWallet.create({ pilotId: p.id, balancePaise: 5000, duesPaise: 0 } as never);
    const pr = await api('POST', '/pilot/payouts', { token: p.access, body: { amountPaise: 5000 } });
    await PilotWallet.updateOne({ pilotId: p.id as never }, { $set: { balancePaise: 100 } });
    const admin = await adminToken();
    expect((await api('POST', `/admin/payouts/${pr.body.data.id}/process`, { token: admin, body: { action: 'pay', paymentRef: 'UTR1234567' } })).status).toBe(400);
    expect((await PilotWallet.findOne({ pilotId: p.id as never }).lean())!.balancePaise).toBe(100);
    expect((await api('POST', `/admin/payouts/${pr.body.data.id}/process`, { token: admin, body: { action: 'reject' } })).status).toBe(200);
    expect((await api('POST', '/pilot/payouts', { token: p.access, body: { amountPaise: 100 } })).status).toBe(200);
  });

  it('SOS / report: your own ride works; a pilot can report their assigned ride; invalid id is 400', async () => {
    const r = await login('customer', '9800000010');
    const p = await login('pilot', '9800000011');
    const ride = await seedRide({ riderId: r.id, pilotId: p.id, status: 'in_progress' });
    expect((await api('POST', '/sos', { token: r.access, body: { rideId: String(ride._id) } })).status).toBe(200);
    expect((await api('POST', '/reports', { token: r.access, body: { category: 'safety', message: 'ok report', rideId: String(ride._id) } })).status).toBe(200);
    expect((await api('POST', '/reports', { token: p.access, body: { category: 'safety', message: 'ok report', rideId: String(ride._id) } })).status).toBe(200);
    expect((await api('POST', '/sos', { token: r.access, body: { rideId: 'nope' } })).status).toBe(400);
  });

  it('presign: allow-listed folders/types only; extension comes from the content type; admin may use public folders', () => withDummyR2(async () => {
    const r = await login('customer', '9800000012');
    const p = await login('pilot', '9800000013');
    const admin = await adminToken();
    const ok = await api('POST', '/uploads/presign', { token: p.access, body: { folder: 'kyc', contentType: 'image/png', extension: 'html', sizeBytes: 1000 } });
    expect(ok.status).toBe(200);
    expect(ok.body.data.key).toMatch(new RegExp(`^kyc/${p.id}/[0-9a-f-]+\\.png$`));
    expect((await api('POST', '/uploads/presign', { token: r.access, body: { folder: 'student', contentType: 'image/jpeg', sizeBytes: 1000 } })).status).toBe(200);
    for (const [tok, folder, type] of [
      [r.access, 'student', 'image/svg+xml'], [r.access, 'uploads', 'image/png'], [r.access, 'branding', 'image/png'],
      [r.access, 'student/../kyc', 'image/png'], [r.access, 'Student', 'image/png'], [r.access, '/student', 'image/png'], [r.access, 'student//x', 'image/png'],
      [p.access, 'kyc', 'text/html'], [p.access, 'kyc', 'application/javascript'], [admin, 'uploads', 'text/html'], [admin, 'uploads/../kyc', 'image/png'], [admin, 'secret', 'image/png'],
    ] as const) {
      const res = await api('POST', '/uploads/presign', { token: tok, body: { folder, contentType: type, sizeBytes: 1000 } });
      expect(res.status, `${folder} ${type}`).toBeGreaterThanOrEqual(400);
      expect(res.status, `${folder} ${type}`).toBeLessThan(500);
    }
    const a = await api('POST', '/uploads/presign', { token: admin, body: { folder: 'branding', contentType: 'image/webp', sizeBytes: 1000 } });
    expect(a.status).toBe(200);
    expect(a.body.data.key).toMatch(/^branding\/.+\.webp$/);
  }));

  it('error mapping: bad JSON 400, oversized 413, rate limit 429, unknown route 404', async () => {
    const bad = await api('POST', '/auth/otp/request', { headers: { 'content-type': 'application/json' }, body: '{"x":' as never });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('BAD_REQUEST');
    expect((await api('POST', '/auth/otp/request', { body: { phone: '9800000014', app: 'customer', pad: 'x'.repeat(2_000_000) } })).status).toBe(413);
    const ip = '203.0.113.50';
    const codes: number[] = [];
    for (let i = 0; i < 13; i++) codes.push((await api('POST', '/admin/login', { ip, body: { email: 'ops@prila.local', password: 'wrong-pass' } })).status);
    expect(codes.slice(10)).toEqual([429, 429, 429]);
    expect((await api('GET', '/nope')).status).toBe(404);
  });

  it('pilot-only suspended flag does not break an active pilot (guard caches positives only)', async () => {
    const p = await login('pilot', '9800000015');
    for (let i = 0; i < 3; i++) expect((await api('GET', '/pilot/wallet', { token: p.access })).status).toBe(200);
    expect((await Pilot.findById(p.id).lean())!.status).toBe('active');
  });
});
