import { describe, expect, it } from 'vitest';
import { setupTestApp } from '../helpers.js';
import { env } from '../../src/config/env.js';
import { Pilot, Rider } from '../../src/modules/auth/model.js';
import { Ride } from '../../src/modules/rides/model.js';
import { PayoutRequest, PilotWallet } from '../../src/modules/ledger/model.js';
import { createShareToken } from '../../src/modules/share/service.js';
import { api, login, now, OID, seedRide, TEST_SECRET, withDummyR2 } from './util.js';

setupTestApp();

const denied = (s: number) => [403, 404].includes(s);

describe('5. rider A vs rider B (IDOR)', () => {
  it('A cannot read / cancel / boost / rate / share B\'s ride', async () => {
    const a = await login('customer', '9200000001');
    const b = await login('customer', '9200000002');
    const ride = await seedRide({ riderId: b.id, status: 'searching' });
    const completed = await seedRide({ riderId: b.id, status: 'completed' });
    const id = String(ride._id);
    expect(denied((await api('GET', `/rides/${id}`, { token: a.access })).status)).toBe(true);
    expect(denied((await api('POST', `/rides/${id}/cancel`, { token: a.access, body: { reasonCode: 'PLAN_CHANGED' } })).status)).toBe(true);
    expect(denied((await api('POST', `/rides/${id}/boost`, { token: a.access, body: { boostPaise: 1000 } })).status)).toBe(true);
    expect(denied((await api('POST', `/rides/${String(completed._id)}/rate`, { token: a.access, body: { rating: 1, tags: [] } })).status)).toBe(true);
    expect(denied((await api('POST', `/rides/${id}/share`, { token: a.access })).status)).toBe(true);
    // B's ride is untouched.
    expect((await Ride.findById(id))!.status).toBe('searching');
  });

  it('A\'s ride list and active ride never include B\'s rides', async () => {
    const a = await login('customer', '9200000003');
    const b = await login('customer', '9200000004');
    await seedRide({ riderId: b.id, status: 'in_progress' });
    const list = await api('GET', '/rides', { token: a.access });
    expect(list.body.data.items).toHaveLength(0);
    expect((await api('GET', '/rides/active', { token: a.access })).body.data.ride).toBeNull();
  });

  it('mass assignment: PATCH /rider/profile ignores phone / status / ridePin / id / dobLocked', async () => {
    const a = await login('customer', '9200000005');
    const before = await Rider.findById(a.id).lean();
    await api('PATCH', '/rider/profile', {
      token: a.access,
      body: { name: 'Mallory', phone: '+910000000000', status: 'suspended', _id: OID, ridePin: '0000', shakthiBlocked: false, studentStatus: 'approved', studentVerified: true },
    });
    const after = await Rider.findById(a.id).lean();
    expect(after!.phone).toBe(before!.phone);
    expect(after!.status).toBe(before!.status);
    expect(after!.ridePin ?? null).toBe(before!.ridePin ?? null);
    expect(after!.studentStatus ?? 'none').toBe(before!.studentStatus ?? 'none');
    expect(String(after!._id)).toBe(a.id);
  });

  it('student ID: a rider cannot submit another rider\'s storage key', async () => {
    const a = await login('customer', '9200000006');
    const b = await login('customer', '9200000007');
    const res = await api('POST', '/rider/student-verification', {
      token: a.access,
      body: { collegeName: 'Test College', frontKey: `student/${b.id}/a.jpg`, backKey: `student/${b.id}/b.jpg` },
    });
    expect(res.status).toBe(400);
    const trav = await api('POST', '/rider/student-verification', {
      token: a.access,
      body: { collegeName: 'Test College', frontKey: `student/${a.id}/../${b.id}/a.jpg`, backKey: `student/${a.id}/b.jpg` },
    });
    expect(trav.status).toBe(400);
  });
});

describe('6. pilot A vs pilot B (IDOR)', () => {
  it('A cannot read or act on B\'s ride', async () => {
    const rider = await login('customer', '9200000010');
    const a = await login('pilot', '9200000011');
    const b = await login('pilot', '9200000012');
    const ride = await seedRide({ riderId: rider.id, pilotId: b.id, status: 'pilot_arriving', serviceType: 'parcel' });
    const id = String(ride._id);
    expect(denied((await api('GET', `/pilot/rides/${id}`, { token: a.access })).status)).toBe(true);
    for (const [path, body] of [
      [`/pilot/rides/${id}/arrived`, {}],
      [`/pilot/rides/${id}/start`, { otp: '1234', idempotencyKey: 'idem-12345678' }],
      [`/pilot/rides/${id}/complete`, { idempotencyKey: 'idem-12345678' }],
      [`/pilot/rides/${id}/cancel`, { reasonCode: 'vehicle_problem' }],
    ] as const) {
      const r = await api('POST', path, { token: a.access, body });
      expect(denied(r.status), `${path} -> ${r.status}`).toBe(true);
    }
    expect(denied((await api('GET', `/pilot/rides/${id}/sender-contact`, { token: a.access })).status)).toBe(true);
    const done = await seedRide({ riderId: rider.id, pilotId: b.id, status: 'completed' });
    expect(denied((await api('POST', `/pilot/rides/${done._id}/rate`, { token: a.access, body: { rating: 1, tags: [] } })).status)).toBe(true);
    expect((await Ride.findById(id))!.status).toBe('pilot_arriving');
  });

  it('A cannot accept a ride that was never offered to A', async () => {
    const rider = await login('customer', '9200000013');
    const a = await login('pilot', '9200000014');
    const ride = await seedRide({ riderId: rider.id, status: 'searching' });
    const r = await api('POST', `/pilot/rides/${ride._id}/accept`, { token: a.access, body: { idempotencyKey: 'idem-12345678' } });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect((await Ride.findById(ride._id))!.pilotId ?? null).toBeNull();
  });

  it('wallet / ledger / payouts / payout are scoped to the token; a pilotId query/body param is ignored', async () => {
    const a = await login('pilot', '9200000015');
    const b = await login('pilot', '9200000016');
    await PilotWallet.create({ pilotId: b.id, balancePaise: 987654, duesPaise: 0 } as never);
    await PayoutRequest.create({ pilotId: b.id, amountPaise: 1000, method: 'upi', status: 'requested' } as never);
    for (const url of [`/pilot/wallet?pilotId=${b.id}`, `/pilot/ledger?pilotId=${b.id}`, `/pilot/payouts?pilotId=${b.id}`, `/pilot/payout?pilotId=${b.id}`, `/pilot/earnings?pilotId=${b.id}`]) {
      const r = await api('GET', url, { token: a.access });
      expect(r.raw.includes('987654'), url).toBe(false);
      if (url.includes('/payouts')) expect(r.body.data.items).toHaveLength(0);
    }
  });

  it('KYC: A cannot attach B\'s uploaded keys (front, back, traversal) to A\'s application', async () => {
    const a = await login('pilot', '9200000017');
    const b = await login('pilot', '9200000018');
    await Pilot.updateOne({ _id: a.id }, { $set: { vehicleType: 'bike' } });
    for (const key of [`kyc/${b.id}/x.jpg`, `kyc/${a.id}/../${b.id}/x.jpg`, `../kyc/${b.id}/x.jpg`, `uploads/x.jpg`]) {
      const r = await api('PUT', '/pilot/kyc/documents/dl', { token: a.access, body: { key, backKey: `kyc/${a.id}/back.jpg` } });
      expect(r.status, key).toBeGreaterThanOrEqual(400);
    }
    expect((await Pilot.findById(a.id).lean())!.kycDocs ?? []).toHaveLength(0);
  });

  it('KYC signed URLs are admin-only: a pilot/rider cannot call /admin/kyc/:id or /admin/kyc/students', async () => {
    const a = await login('pilot', '9200000019');
    const r = await login('customer', '9200000020');
    for (const t of [a.access, r.access]) {
      expect((await api('GET', `/admin/kyc/${a.id}`, { token: t })).status).toBe(403);
      expect((await api('GET', '/admin/kyc/students?status=all', { token: t })).status).toBe(403);
    }
  });
});

describe('7. uploads / presign', () => {
  it('KYC uploads: riders refused; keys forced under the caller\'s own folder', () => withDummyR2(async () => {
    const rider = await login('customer', '9200000030');
    const pilot = await login('pilot', '9200000031');
    expect((await api('POST', '/uploads/presign', { token: rider.access, body: { folder: 'kyc', contentType: 'image/jpeg' } })).status).toBe(403);
    expect((await api('POST', '/uploads/presign', { token: pilot.access, body: { folder: 'student', contentType: 'image/jpeg' } })).status).toBe(403);
    const ok = await api('POST', '/uploads/presign', { token: pilot.access, body: { folder: 'kyc/someone-else', contentType: 'image/jpeg', sizeBytes: 1000 } });
    expect(ok.status).toBe(200);
    expect(ok.body.data.key.startsWith(`kyc/${pilot.id}/`)).toBe(true);
    expect(ok.body.data.uploadUrl).toContain('dummy-private');
    expect(ok.body.data.publicUrl).toBeNull();
  }));

  it('FINDING-PROBE: arbitrary folders / content types must not be presignable into the PUBLIC bucket path', async () => {
    const rider = await login('customer', '9200000032');
    const r = await api('POST', '/uploads/presign', { token: rider.access, body: { folder: 'branding', contentType: 'text/html', extension: 'html' } });
    // Secure behaviour: refuse (4xx) or at least never hand back a public URL for rider-controlled HTML.
    expect(r.status >= 400 || r.body.data.publicUrl === null).toBe(true);
  });

  it('FINDING-PROBE: folder traversal strings are rejected', async () => {
    const rider = await login('customer', '9200000033');
    const r = await api('POST', '/uploads/presign', { token: rider.access, body: { folder: 'x/../kyc/abc', contentType: 'image/png' } });
    expect(r.status).toBeGreaterThanOrEqual(400);
  });
});

describe('8. share links', () => {
  it('forged, tampered and expired share tokens are rejected; real token leaks no PII/fare', async () => {
    const rider = await login('customer', '9200000040');
    const stranger = await login('customer', '9200000042'); // a rider can only have one live ride
    const ride = await seedRide({ riderId: rider.id, status: 'in_progress' });
    const other = await seedRide({ riderId: stranger.id, status: 'in_progress' });
    const { token } = await createShareToken(rider.id, String(ride._id));
    const good = await api('GET', `/share/rides/${token}`);
    expect(good.status).toBe(200);
    for (const k of ['phone', 'riderId', 'pilotId', 'fareTotalPaise', 'startOtp', 'otp']) expect(good.raw).not.toContain(`"${k}"`);

    const [, exp, sig] = token.split('.');
    expect((await api('GET', `/share/rides/${other._id}.${exp}.${sig}`)).status).toBe(400); // swap ride id, keep signature
    expect((await api('GET', `/share/rides/${ride._id}.${Number(exp) + 99999}.${sig}`)).status).toBe(400); // extend expiry
    expect((await api('GET', `/share/rides/${ride._id}.${exp}.AAAA`)).status).toBe(400);
    expect((await api('GET', `/share/rides/not-a-token`)).status).toBe(400);
    const expiredBody = `${ride._id}.${now() - 10}`;
    const { createHmac } = await import('node:crypto');
    const signed = (body: string, secret: string) => `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
    expect((await api('GET', `/share/rides/${signed(expiredBody, env().SHARE_TOKEN_SECRET)}`)).status).toBe(410);
    // Share links have their own secret: one signed with the login (JWT) secret is refused.
    expect((await api('GET', `/share/rides/${signed(`${ride._id}.${exp}`, TEST_SECRET)}`)).status).toBe(400);
  });

  it('a share token is not usable as a bearer JWT', async () => {
    const rider = await login('customer', '9200000041');
    const ride = await seedRide({ riderId: rider.id, status: 'in_progress' });
    const { token } = await createShareToken(rider.id, String(ride._id));
    expect((await api('GET', '/rider/me', { token })).status).toBe(401);
  });
});
