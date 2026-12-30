import { beforeAll, describe, expect, it } from 'vitest';
import { setupTestApp, profileFill } from '../helpers.js';
import { City, FareRule } from '../../src/modules/app/model.js';
import { Pilot, Rider } from '../../src/modules/auth/model.js';
import { PayoutRequest, PilotWallet } from '../../src/modules/ledger/model.js';
import { adminToken, api, login, OID, saveUpi, seedRide } from './util.js';

setupTestApp();

// The one-open-payout-per-pilot guarantee is a partial unique index: make sure it is built before the race probes.
beforeAll(async () => {
  await PayoutRequest.createIndexes();
});

const fullFare = (cityId: unknown) => ({
  cityId, serviceType: 'bike', version: 1, baseFarePaise: 2000, perKmPaise: 800, perMinutePaise: 100, minimumFarePaise: 3000,
  nightMultiplier: 1, surgeMultiplier: 1, waitingPerMinutePaise: 0, cancellationFeePaise: 2000, platformFeePaise: 500,
});
const estimateBody = (shakthi: boolean) => ({
  serviceType: 'bike',
  pickup: { lat: 17.9689, lng: 79.5941 },
  drop: { lat: 17.98, lng: 79.61 },
  shakthiRequested: shakthi,
});

describe('9. Prila business-logic bypasses', () => {
  it('incomplete profile (profileCompleted:false) cannot POST /rides', async () => {
    profileFill.on = false;
    try {
      const r = await login('customer', '9300000001');
      const me = await api('GET', '/rider/me', { token: r.access });
      expect(me.body.data.profileCompleted).toBe(false);
      const res = await api('POST', '/rides', { token: r.access, body: { quoteId: 'quote-does-not-matter', idempotencyKey: 'idem-12345678' } });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toMatch(/PROFILE/i);
      const est = await api('POST', '/rides/estimate', { token: r.access, body: estimateBody(false) });
      // Estimating is allowed to be open, but must never 5xx.
      expect(est.status).toBeLessThan(500);
    } finally {
      profileFill.on = true;
    }
  });

  it('male rider: shakthiRequested=true is refused (estimate) and cannot be smuggled through a stale quote (book)', async () => {
    const city = await City.findOne({ slug: 'warangal' });
    await City.updateOne({ _id: city!._id }, { $set: { shakthiEnabled: true } });
    await FareRule.create(fullFare(city!._id) as never);
    const r = await login('customer', '9300000002'); // DONE_PROFILE => male
    const res = await api('POST', '/rides/estimate', { token: r.access, body: estimateBody(true) });
    expect(res.status).toBe(403);
    const plain = await api('POST', '/rides/estimate', { token: r.access, body: estimateBody(false) });
    expect(plain.status).toBe(200);
    expect(plain.body.data.shakthiAvailability).toBeUndefined(); // not even shown to a man
  });

  it('shakthiEnabled=false city refuses Shakthi even for a woman', async () => {
    const city = await City.findOne({ slug: 'warangal' });
    await City.updateOne({ _id: city!._id }, { $set: { shakthiEnabled: false } });
    await FareRule.create(fullFare(city!._id) as never);
    const r = await login('customer', '9300000003');
    await Rider.updateOne({ _id: r.id }, { $set: { gender: 'female' } });
    expect((await api('POST', '/rides/estimate', { token: r.access, body: estimateBody(true) })).status).toBe(403);
  });

  it('FINDING-PROBE: a male rider cannot self-declare "female" via PATCH /rider/profile to unlock Shakthi', async () => {
    const city = await City.findOne({ slug: 'warangal' });
    await City.updateOne({ _id: city!._id }, { $set: { shakthiEnabled: true } });
    await FareRule.create(fullFare(city!._id) as never);
    const r = await login('customer', '9300000004'); // male
    const flip = await api('PATCH', '/rider/profile', { token: r.access, body: { gender: 'female' } });
    const res = await api('POST', '/rides/estimate', { token: r.access, body: estimateBody(true) });
    // Secure behaviour: the gender change is refused (locked once set / needs support) OR Shakthi stays refused.
    expect(flip.status >= 400 || res.status === 403).toBe(true);
  });

  it('approved pilot cannot mutate locked name / gender / vehicle number / city through onboarding endpoints', async () => {
    const p = await login('pilot', '9300000010');
    const city = await City.findOne({ slug: 'warangal' });
    await Pilot.updateOne(
      { _id: p.id },
      { $set: { kycStatus: 'approved', name: 'Original Name', gender: 'female', declaredGender: 'female', vehicleType: 'bike', vehicleNumber: 'TS01AB1234', cityId: city!._id, citySlug: 'warangal', dob: new Date('1995-01-01') } },
    );
    const refPilot = await login('pilot', '9300000019');
    const refCode = (await api('POST', '/pilot/referrals/generate', { token: refPilot.access })).body.data.referralCode as string;
    const attempt = await api('PUT', '/pilot/onboarding/profile', {
      token: p.access,
      body: { citySlug: 'warangal', vehicleType: 'auto', name: 'Hacker Name', dob: '1990-01-01', gender: 'male', vehicleNumber: 'XX99ZZ9999', referralCode: refCode },
    });
    expect(attempt.status).toBeGreaterThanOrEqual(400);
    const after = await Pilot.findById(p.id).lean();
    expect(after!.name).toBe('Original Name');
    expect(after!.gender).toBe('female');
    expect(after!.declaredGender).toBe('female');
    expect(after!.vehicleNumber).toBe('TS01AB1234');
    expect(after!.vehicleType).toBe('bike');
    // Documents cannot be swapped after approval either.
    const doc = await api('PUT', '/pilot/kyc/documents/dl', { token: p.access, body: { key: `kyc/${p.id}/new.jpg` } });
    expect(doc.status).toBeGreaterThanOrEqual(400);
    // And a pilot can never set the verified `gender` through any pilot route (Shakthi prefs for a non-woman refused).
    const man = await login('pilot', '9300000011');
    await Pilot.updateOne({ _id: man.id }, { $set: { kycStatus: 'approved', gender: 'male' } });
    expect((await api('PATCH', '/pilot/shakthi-preferences', { token: man.access, body: { shakthiOnlyMode: true } })).status).toBe(403);
  });

  it('pending-KYC pilot cannot change gender either (locked after submit)', async () => {
    const p = await login('pilot', '9300000012');
    const city = await City.findOne({ slug: 'warangal' });
    await Pilot.updateOne({ _id: p.id }, { $set: { kycStatus: 'pending', declaredGender: 'male', cityId: city!._id } });
    const res = await api('PUT', '/pilot/onboarding/profile', {
      token: p.access,
      body: { citySlug: 'warangal', vehicleType: 'bike', name: 'Someone', dob: '1995-01-01', gender: 'female' },
    });
    expect(res.status).toBe(403);
  });

  it('pilot who is not KYC-approved cannot go online', async () => {
    const p = await login('pilot', '9300000013');
    const res = await api('POST', '/pilot/online', { token: p.access, body: { online: true, lat: 17.9689, lng: 79.5941 } });
    expect(res.status).toBe(403);
  });
});

describe('10. bulk student approval abuse', () => {
  const seedPending = async (n: number) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const r = await Rider.create({ phone: `+9195${String(1000000 + i)}`, name: `S${i}`, gender: 'male', dob: new Date('2004-01-01'), studentStatus: 'pending', studentSubmittedAt: new Date() } as never);
      ids.push(String(r._id));
    }
    return ids;
  };

  it('requires an admin token', async () => {
    const r = await login('customer', '9400000001');
    const p = await login('pilot', '9400000002');
    for (const t of [r.access, p.access, undefined]) {
      expect([401, 403]).toContain((await api('POST', '/admin/kyc/students/bulk-approve', { token: t, body: { mode: 'selected', ids: [OID] } })).status);
    }
  });

  it('rejects oversized batches, empty batches, invalid ObjectIds, operator objects and bad modes', async () => {
    const admin = await adminToken();
    const post = (body: unknown) => api('POST', '/admin/kyc/students/bulk-approve', { token: admin, body });
    const big = Array.from({ length: 101 }, (_, i) => OID.slice(0, -3) + String(100 + i));
    expect((await post({ mode: 'selected', ids: big })).status).toBe(400);
    expect((await post({ mode: 'selected', ids: [] })).status).toBe(400);
    expect((await post({ mode: 'selected', ids: ['nope'] })).status).toBe(400);
    expect((await post({ mode: 'selected', ids: [{ $ne: null }] })).status).toBe(400);
    expect((await post({ mode: 'selected', ids: { $ne: null } })).status).toBe(400);
    expect((await post({ mode: { $ne: 'x' } })).status).toBe(400);
    expect((await post({ mode: 'all_pending', before: 'not-a-date' })).status).toBe(400);
    expect((await post({ mode: 'all_pending', before: { $gt: '' } })).status).toBe(400);
    expect((await post({})).status).toBe(400);
    expect((await post({ mode: 'selected', ids: [OID], extra: 1 })).status).toBeLessThan(500);
  });

  it('only touches rows that are still pending; approved / rejected / none are skipped; audit row written', async () => {
    const admin = await adminToken();
    const [pending] = await seedPending(1);
    const approved = await Rider.create({ phone: '+919500000001', studentStatus: 'approved', studentVerifiedUntil: new Date('2026-01-01') } as never);
    const rejected = await Rider.create({ phone: '+919500000002', studentStatus: 'rejected', studentRejectionReason: 'blurry' } as never);
    const none = await Rider.create({ phone: '+919500000003' } as never);
    const res = await api('POST', '/admin/kyc/students/bulk-approve', {
      token: admin,
      body: { mode: 'selected', ids: [pending!, String(approved._id), String(rejected._id), String(none._id), OID] },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.approvedCount).toBe(1);
    expect(res.body.data.skippedCount).toBe(4);
    expect((await Rider.findById(approved._id).lean())!.studentVerifiedUntil!.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect((await Rider.findById(rejected._id).lean())!.studentStatus).toBe('rejected');
    expect((await Rider.findById(none._id).lean())!.studentStatus ?? 'none').toBe('none');
    const { AdminAuditLog } = await import('../../src/modules/app/model.js');
    expect(await AdminAuditLog.countDocuments({ action: 'student_id.bulk_approve' })).toBe(1);
  });

  it('all_pending is capped per call: one click never approves an unlimited queue', async () => {
    const admin = await adminToken();
    await seedPending(120);
    const res = await api('POST', '/admin/kyc/students/bulk-approve', { token: admin, body: { mode: 'all_pending' } });
    // Secure behaviour: bounded per call (like mode=selected, max 100).
    expect(res.body.data.approvedCount).toBe(100);
    expect(await Rider.countDocuments({ studentStatus: 'pending' })).toBe(20);
  });
});

describe('11. payouts, money & ratings', () => {
  it('payout request rejects zero, negative, fractional, string and over-balance amounts', async () => {
    const p = await login('pilot', '9500000010');
    await saveUpi(p.access);
    await PilotWallet.create({ pilotId: p.id, balancePaise: 5000, duesPaise: 0 } as never);
    for (const amountPaise of [0, -5, 1.5, '1000', null, 6000, 1e21]) {
      const r = await api('POST', '/pilot/payouts', { token: p.access, body: { amountPaise } });
      expect(r.status, String(amountPaise)).toBeGreaterThanOrEqual(400);
    }
    expect(await PayoutRequest.countDocuments({})).toBe(0);
  });

  it('FINDING-PROBE: 6 concurrent payout requests create at most ONE pending payout', async () => {
    const p = await login('pilot', '9500000011');
    await saveUpi(p.access);
    await PilotWallet.create({ pilotId: p.id, balancePaise: 5000, duesPaise: 0 } as never);
    await Promise.all(
      Array.from({ length: 6 }, () => api('POST', '/pilot/payouts', { token: p.access, body: { amountPaise: 5000 } })),
    );
    expect(await PayoutRequest.countDocuments({ pilotId: p.id as never })).toBe(1);
  });

  it('FINDING-PROBE: boost has an upper bound', async () => {
    const r = await login('customer', '9500000012');
    const ride = await seedRide({ riderId: r.id, status: 'searching' });
    const res = await api('POST', `/rides/${ride._id}/boost`, { token: r.access, body: { boostPaise: 100_000_000_000 } });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it('rating is bounded 1..5 and integer', async () => {
    const r = await login('customer', '9500000013');
    const ride = await seedRide({ riderId: r.id, status: 'completed' });
    for (const rating of [0, 6, 4.5, '5', -1, null]) {
      expect((await api('POST', `/rides/${ride._id}/rate`, { token: r.access, body: { rating, tags: [] } })).status, String(rating)).toBe(400);
    }
  });

  it('FINDING-PROBE: SOS / report with a ride that is not yours is refused (no ownership check on rideId)', async () => {
    const a = await login('customer', '9500000014');
    const b = await login('customer', '9500000015');
    const bRide = await seedRide({ riderId: b.id, status: 'in_progress' });
    const res = await api('POST', '/sos', { token: a.access, body: { rideId: String(bRide._id), lat: 1, lng: 1 } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    const rep = await api('POST', '/reports', { token: a.access, body: { category: 'safety', message: 'not my ride', rideId: String(bRide._id) } });
    expect(rep.status).toBeGreaterThanOrEqual(400);
  });
});
