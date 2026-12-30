import { describe, expect, it } from 'vitest';
import { AdminAuditLog, City, FareRule, Zone } from '../src/modules/app/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { PilotWallet } from '../src/modules/ledger/model.js';
import { Ride } from '../src/modules/rides/model.js';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';

setupTestApp();

let seq = 0;
const PICKUP = { lat: 17.9689, lng: 79.5941, name: 'Hanamkonda Chowrasta' };
const DROP = { lat: 17.97, lng: 79.6, name: 'Warangal Fort' };

async function adminToken() {
  const res = await app.inject({
    method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' },
  });
  return res.json().data.accessToken as string;
}

function call(token: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) {
  return app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload });
}

async function newPilot(extra: Record<string, unknown> = {}) {
  const p = await Pilot.create({ phone: `96${String(10_000_000 + seq++).slice(1)}`, status: 'active', ...extra });
  return { id: String(p._id), token: app.jwt.sign({ sub: String(p._id), typ: 'pilot' }) };
}

async function fares() {
  const city = await City.findOne();
  for (const serviceType of ['bike', 'parcel'] as const) {
    await FareRule.findOneAndUpdate(
      { cityId: city!._id, serviceType },
      {
        cityId: city!._id, serviceType, version: 1, baseFarePaise: 5000, perKmPaise: 0, perMinutePaise: 0,
        minimumFarePaise: 5000, nightMultiplier: 1, surgeMultiplier: 1, waitingPerMinutePaise: 0,
        cancellationFeePaise: 2000, platformFeePaise: 0,
      },
      { upsert: true },
    );
  }
  return city!;
}

async function onlinePilot(name: string, vehicleNumber: string) {
  const city = await City.findOne();
  const p = await newPilot({
    name, vehicleType: 'bike', vehicleNumber, kycStatus: 'approved', cityId: city!._id, photoKey: `kyc/x/selfie.jpg`,
  });
  const res = await call(p.token, 'POST', '/pilot/online', { online: true, lat: PICKUP.lat, lng: PICKUP.lng });
  expect(res.statusCode).toBe(200);
  return p;
}

async function bookRide(serviceType: 'bike' | 'parcel', payAt?: 'pickup' | 'drop') {
  const city = await fares();
  const r = await Rider.create({ ...DONE_PROFILE, phone: `97${String(10_000_000 + seq++).slice(1)}`, name: 'Sita Sender' });
  const t = app.jwt.sign({ sub: String(r._id), typ: 'access' });
  const est = await call(t, 'POST', '/rides/estimate', { serviceType, pickup: PICKUP, drop: DROP, cityId: String(city._id) });
  expect(est.statusCode).toBe(200);
  const book = await call(t, 'POST', '/rides', {
    quoteId: est.json().data.quoteId, idempotencyKey: `book-${seq++}-xyz`, paymentMethod: 'cash', ...(payAt ? { payAt } : {}),
  });
  expect(book.statusCode).toBe(200);
  return { rider: t, riderPhone: r.phone, rideId: book.json().data.id as string, otp: book.json().data.startOtp as string };
}

/* ───────────────────────────────── KYC ───────────────────────────────── */

describe('KYC: sign-up profile, draft documents, submit, per-document review', () => {
  const year = new Date().getUTCFullYear();
  const FUTURE = `${year + 3}-06-30`;
  const put = (token: string, url: string, payload: object) =>
    app.inject({ method: 'PUT', url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload });
  const patchAdmin = (token: string, url: string, payload: object) =>
    app.inject({ method: 'POST', url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload });

  const PROFILE = {
    language: 'te', citySlug: 'warangal', vehicleType: 'bike', name: 'Ravi Kumar', dob: '1999-04-12', gender: 'male',
  };
  const key = (id: string, n: string) => `kyc/${id}/${n}-${seq++}.jpg`;
  const DOC_BODY: Record<string, (id: string) => object> = {
    selfie: (id) => ({ key: key(id, 'selfie') }),
    dl: (id) => ({ key: key(id, 'dl-f'), backKey: key(id, 'dl-b'), meta: { number: 'TS09 20110012345', expiry: FUTURE } }),
    rc: (id) => ({
      key: key(id, 'rc-f'), backKey: key(id, 'rc-b'),
      meta: { vehicleNumber: 'ts-03-ab-1234', model: 'Honda Activa', manufacturingYear: 2021 },
    }),
    vehicle_photo: (id) => ({ key: key(id, 'veh') }),
    insurance: (id) => ({ key: key(id, 'ins'), meta: { expiry: FUTURE } }),
    aadhaar: (id) => ({ key: key(id, 'aa-f'), backKey: key(id, 'aa-b'), meta: { last4: '1234' } }),
  };
  async function uploadAll(p: { id: string; token: string }, ids = Object.keys(DOC_BODY)) {
    for (const d of ids) {
      const r = await put(p.token, `/pilot/kyc/documents/${d}`, DOC_BODY[d]!(p.id));
      expect(r.statusCode, `${d}: ${r.body}`).toBe(200);
    }
  }

  it('validates the sign-up profile: 18+, open city, language', async () => {
    const p = await newPilot();
    const young = new Date();
    young.setUTCFullYear(young.getUTCFullYear() - 17);
    const under = await put(p.token, '/pilot/onboarding/profile', { ...PROFILE, dob: young.toISOString().slice(0, 10) });
    expect(under.json().error.code).toBe('UNDERAGE');
    expect((await put(p.token, '/pilot/onboarding/profile', { ...PROFILE, citySlug: 'nowhere' })).statusCode).toBe(400);
    expect((await put(p.token, '/pilot/onboarding/profile', { ...PROFILE, language: 'hi' })).statusCode).toBe(400);

    const referrer = await newPilot();
    const refCode = (await call(referrer.token, 'POST', '/pilot/referrals/generate')).json().data.referralCode as string;
    const ok = await put(p.token, '/pilot/onboarding/profile', { ...PROFILE, referralCode: refCode.toLowerCase() });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toMatchObject({
      onboarding: 'draft',
      profile: { language: 'te', citySlug: 'warangal', gender: 'male', referralCode: refCode, complete: true },
    });
    // Pilot sign-up only offers cities that have an active service zone.
    const wc = (await City.findOne({ slug: 'warangal' }))!;
    await Zone.create({
      cityId: wc._id, name: 'Core', enabled: true, type: 'service', version: 1,
      polygon: { type: 'Polygon', coordinates: [[[79.5, 17.9], [79.7, 17.9], [79.7, 18.1], [79.5, 18.1], [79.5, 17.9]]] },
    });
    const cities = (await call(p.token, 'GET', '/pilot/onboarding/cities')).json().data.items;
    expect(cities.map((c: { slug: string }) => c.slug)).toContain('warangal');
    // Declared gender never touches the admin-verified one used by Shakti matching.
    expect((await Pilot.findById(p.id).lean())?.gender).toBe('unspecified');
  });

  it('checks typed fields per document and never stores a full Aadhaar number', async () => {
    const p = await newPilot();
    expect((await put(p.token, '/pilot/kyc/documents/dl', DOC_BODY.dl!(p.id))).json().error.code).toBe('KYC_PROFILE_MISSING');
    await put(p.token, '/pilot/onboarding/profile', PROFILE);
    // Auto-only document is not in a bike checklist.
    expect((await put(p.token, '/pilot/kyc/documents/permit', { key: key(p.id, 'pm'), meta: { expiry: FUTURE } })).statusCode).toBe(400);

    const dl = DOC_BODY.dl!(p.id) as { meta: object };
    const base = { ...(DOC_BODY.dl!(p.id) as object) };
    expect((await put(p.token, '/pilot/kyc/documents/dl', { ...base, meta: { ...dl.meta, number: 'XX' } })).statusCode).toBe(400);
    const expired = await put(p.token, '/pilot/kyc/documents/dl', { ...base, meta: { ...dl.meta, expiry: '2020-01-01' } });
    expect(expired.json().error.message).toContain('expired');
    const noBack = await put(p.token, '/pilot/kyc/documents/dl', { key: key(p.id, 'dl'), meta: dl.meta });
    expect(noBack.statusCode).toBe(400);
    const other = await newPilot();
    expect((await put(p.token, '/pilot/kyc/documents/selfie', { key: key(other.id, 'selfie') })).statusCode).toBe(400);

    const full = await put(p.token, '/pilot/kyc/documents/aadhaar', {
      ...(DOC_BODY.aadhaar!(p.id) as object), meta: { last4: '123456789012' },
    });
    expect(full.statusCode).toBe(400);
    const ok = await put(p.token, '/pilot/kyc/documents/aadhaar', {
      ...(DOC_BODY.aadhaar!(p.id) as object), meta: { last4: '9012', number: '123456789012' },
    });
    expect(ok.statusCode).toBe(200);
    const stored = (await Pilot.findById(p.id).lean())!.kycDocs!.find((d) => d.docId === 'aadhaar')!;
    expect(stored.meta).toEqual({ last4: '9012' });
    expect(JSON.stringify(stored)).not.toContain('123456789012');
    expect((await put(p.token, '/pilot/kyc/documents/rc', {
      ...(DOC_BODY.rc!(p.id) as object), meta: { vehicleNumber: 'HELLO', model: 'Activa', manufacturingYear: 2021 },
    })).statusCode).toBe(400);
  });

  it('keeps drafts, submits, lets admin send back one document with a reason, then approve', async () => {
    const admin = await adminToken();
    const p = await newPilot();
    await put(p.token, '/pilot/onboarding/profile', PROFILE);

    // Progress is saved per document: "close the app" and everything is still there.
    await uploadAll(p, ['selfie', 'dl', 'rc']);
    const draft = (await call(p.token, 'GET', '/pilot/kyc')).json().data;
    expect(draft).toMatchObject({ status: 'not_started', onboarding: 'draft', canSubmit: false });
    expect(draft.documents.find((d: { id: string }) => d.id === 'dl')).toMatchObject({ state: 'uploaded', uploaded: true });
    expect(draft.documents.find((d: { id: string }) => d.id === 'insurance')).toMatchObject({ state: 'pending', uploaded: false });
    expect(draft.documents.find((d: { id: string }) => d.id === 'pan')).toMatchObject({ required: false });

    const rules = { acceptedRules: true };
    const early = await call(p.token, 'POST', '/pilot/kyc/submit', rules);
    expect(early.json().error.code).toBe('KYC_DOCS_MISSING');
    expect(early.json().error.message).toContain('Vehicle insurance');

    await uploadAll(p, ['vehicle_photo', 'insurance', 'aadhaar']);
    expect((await call(p.token, 'POST', '/pilot/kyc/submit', {})).statusCode).toBe(400); // rules must be accepted
    const sent = await call(p.token, 'POST', '/pilot/kyc/submit', rules);
    expect(sent.statusCode).toBe(200);
    expect(sent.json().data).toMatchObject({ status: 'pending', onboarding: 'submitted', vehicleNumber: 'TS03AB1234' });
    expect(sent.json().data.documents.every((d: { uploaded: boolean; state: string }) => !d.uploaded || d.state === 'in_review')).toBe(true);

    // Locked while under review, and cannot go online yet.
    expect((await call(p.token, 'POST', '/pilot/kyc/submit', rules)).json().error.code).toBe('KYC_PENDING');
    expect((await put(p.token, '/pilot/kyc/documents/selfie', DOC_BODY.selfie!(p.id))).json().error.code).toBe('KYC_PENDING');
    expect((await call(p.token, 'POST', '/pilot/online', { online: true, lat: PICKUP.lat, lng: PICKUP.lng })).statusCode).not.toBe(200);

    // Admin sees both sides and the typed fields; raw storage keys are not part of the payload.
    expect((await call(admin, 'GET', '/admin/kyc/count')).json().data).toMatchObject({ pending: 1 });
    const detail = (await call(admin, 'GET', `/admin/kyc/${p.id}`)).json().data;
    expect(detail).toMatchObject({ declaredGender: 'male', age: expect.any(Number), dob: '1999-04-12' });
    const dl = detail.documents.find((d: { docId: string }) => d.docId === 'dl');
    expect(dl.fields).toEqual(expect.arrayContaining([{ field: 'expiry', label: 'Expiry date', value: FUTURE }]));
    expect(dl).toHaveProperty('backUrl');
    expect(JSON.stringify(detail)).not.toMatch(/"(key|backKey)"/);

    // Send back only the RC, with its own reason.
    expect((await call(admin, 'POST', `/admin/kyc/${p.id}/reject`, { docs: [{ docId: 'rc', reason: 'RC photo is blurred' }] })).statusCode).toBe(400);
    const rej = await patchAdmin(admin, `/admin/kyc/${p.id}/reject`, {
      reason: 'RC needs a clearer photo', docs: [{ docId: 'rc', reason: 'Plate number is not readable' }],
    });
    expect(rej.statusCode).toBe(200);
    const seen = (await call(p.token, 'GET', '/pilot/kyc')).json().data;
    expect(seen).toMatchObject({ status: 'rejected', rejectedDocs: ['rc'], canSubmit: false });
    const byId = (id: string) => seen.documents.find((d: { id: string }) => d.id === id);
    expect(byId('rc')).toMatchObject({ state: 'action_needed', rejectReason: 'Plate number is not readable' });
    expect(byId('dl')).toMatchObject({ state: 'uploaded', rejectReason: null });
    expect((await call(p.token, 'POST', '/pilot/kyc/submit', rules)).json().error.code).toBe('KYC_DOCS_MISSING');

    // Re-upload just the RC: the rest are untouched, and with nothing left to fix it goes straight back to review.
    const dlBefore = (await Pilot.findById(p.id).lean())!.kycDocs!.find((d) => d.docId === 'dl')!.key;
    await uploadAll(p, ['rc']);
    const again = (await call(p.token, 'GET', '/pilot/kyc')).json().data;
    expect(again).toMatchObject({ status: 'pending', rejectReason: null, rejectedDocs: [] });
    expect((await Pilot.findById(p.id).lean())!.kycDocs!.find((d) => d.docId === 'dl')!.key).toBe(dlBefore);

    const approve = await patchAdmin(admin, `/admin/kyc/${p.id}/approve`, { gender: 'male' });
    expect(approve.statusCode).toBe(200);
    const done = await Pilot.findById(p.id).lean();
    expect(done).toMatchObject({ kycStatus: 'approved', gender: 'male' });
    expect(done?.photoKey).toMatch(new RegExp(`^kyc/${p.id}/selfie`));
    expect((await call(p.token, 'GET', '/pilot/kyc')).json().data.documents.filter((d: { uploaded: boolean }) => d.uploaded).every((d: { state: string }) => d.state === 'approved')).toBe(true);
  });

  it('rejecting ONE document keeps the others, stores its reason, locks the rest, and a re-upload sends it back to review', async () => {
    const admin = await adminToken();
    const p = await newPilot();
    await put(p.token, '/pilot/onboarding/profile', PROFILE);
    await uploadAll(p, ['selfie', 'dl', 'rc', 'vehicle_photo', 'insurance', 'aadhaar']);
    expect((await call(p.token, 'POST', '/pilot/kyc/submit', { acceptedRules: true })).statusCode).toBe(200);

    const docsOf = async () => new Map((await Pilot.findById(p.id).lean())!.kycDocs!.map((d) => [d.docId, d]));
    const before = await docsOf();
    expect([...before.values()].every((d) => d.status === 'pending')).toBe(true);

    const rej = await patchAdmin(admin, `/admin/kyc/${p.id}/reject`, {
      reason: 'Document is blurry', docs: [{ docId: 'dl', reason: 'Document is blurry' }],
    });
    expect(rej.statusCode).toBe(200);

    // Only the DL is rejected, with its own reason; every other document is exactly as it was.
    const afterReject = await docsOf();
    expect(afterReject.get('dl')).toMatchObject({ status: 'rejected', rejectReason: 'Document is blurry' });
    for (const id of ['selfie', 'rc', 'vehicle_photo', 'insurance', 'aadhaar']) {
      expect(afterReject.get(id)).toMatchObject({ status: 'pending', key: before.get(id)!.key });
      expect(afterReject.get(id)!.rejectReason ?? null).toBeNull();
    }
    const seen = (await call(p.token, 'GET', '/pilot/kyc')).json().data;
    const byId = (id: string) => seen.documents.find((d: { id: string }) => d.id === id);
    expect(seen).toMatchObject({ status: 'rejected', rejectedDocs: ['dl'] });
    expect(byId('dl')).toMatchObject({ status: 'REJECTED', rejectionReason: 'Document is blurry' });
    expect(byId('rc')).toMatchObject({ status: 'PENDING', rejectionReason: null });
    expect(byId('insurance')).toMatchObject({ status: 'PENDING' });
    expect(byId('permit') ?? { status: 'NOT_UPLOADED' }).toMatchObject({ status: 'NOT_UPLOADED' });

    // Cannot go online while rejected.
    expect((await call(p.token, 'POST', '/pilot/online', { online: true, lat: PICKUP.lat, lng: PICKUP.lng })).statusCode).not.toBe(200);

    // Only the rejected document can be replaced or removed; the others are locked.
    const locked = await put(p.token, '/pilot/kyc/documents/rc', DOC_BODY.rc!(p.id));
    expect(locked.statusCode).toBe(409);
    expect(locked.json().error.code).toBe('KYC_DOC_LOCKED');
    expect((await call(p.token, 'DELETE', '/pilot/kyc/documents/rc')).json().error.code).toBe('KYC_DOC_LOCKED');
    expect((await docsOf()).get('rc')!.key).toBe(before.get('rc')!.key);

    // Re-upload the DL: only it flips back to pending with no reason, the aggregate returns to pending.
    const res = await put(p.token, '/pilot/kyc/documents/dl', DOC_BODY.dl!(p.id));
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ status: 'pending', rejectedDocs: [], rejectReason: null });
    const afterFix = await docsOf();
    expect(afterFix.get('dl')).toMatchObject({ status: 'pending' });
    expect(afterFix.get('dl')!.rejectReason ?? null).toBeNull();
    for (const id of ['selfie', 'rc', 'vehicle_photo', 'insurance', 'aadhaar']) {
      expect(afterFix.get(id)!.key).toBe(before.get(id)!.key);
    }
    expect((await Pilot.findById(p.id).lean())!.kycStatus).toBe('pending');
  });

  it('a rejection must flag at least one uploaded document (no empty reject loop)', async () => {
    const admin = await adminToken();
    const p = await newPilot();
    await put(p.token, '/pilot/onboarding/profile', PROFILE);
    await uploadAll(p, ['selfie', 'dl', 'rc', 'vehicle_photo', 'insurance', 'aadhaar']);
    expect((await call(p.token, 'POST', '/pilot/kyc/submit', { acceptedRules: true })).statusCode).toBe(200);
    const statusOf = async () => (await Pilot.findById(p.id).lean())!.kycStatus;

    // Overall reason but nothing ticked: schema refuses it.
    const none = await patchAdmin(admin, `/admin/kyc/${p.id}/reject`, { reason: 'Documents are not clear', docIds: [] });
    expect(none.statusCode).toBe(400);
    expect(none.json().error.code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(none.json().error)).toContain('Select at least one document');
    expect(await statusOf()).toBe('pending');

    // Only ids that were never uploaded (auto-only permit, bogus id): service refuses it before writing.
    for (const body of [
      { reason: 'Permit is missing', docIds: ['permit'] },
      { reason: 'Bad document here', docs: [{ docId: 'nope', reason: 'Not real' }] },
    ]) {
      const bad = await patchAdmin(admin, `/admin/kyc/${p.id}/reject`, body);
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error.code).toBe('KYC_REJECT_NO_DOCS');
      expect(await statusOf()).toBe('pending');
    }
    expect(await AdminAuditLog.countDocuments({ action: 'kyc.reject', 'meta.pilotId': p.id })).toBe(0);

    // One real document ticked: works as before.
    const okRej = await patchAdmin(admin, `/admin/kyc/${p.id}/reject`, { reason: 'Selfie is blurry', docIds: ['selfie'] });
    expect(okRej.statusCode).toBe(200);
    const seen = (await call(p.token, 'GET', '/pilot/kyc')).json().data;
    expect(seen).toMatchObject({ status: 'rejected', rejectedDocs: ['selfie'] });
  });

  it('two documents rejected: the aggregate stays rejected until BOTH are replaced', async () => {
    const admin = await adminToken();
    const p = await newPilot();
    await put(p.token, '/pilot/onboarding/profile', PROFILE);
    await uploadAll(p, ['selfie', 'dl', 'rc', 'vehicle_photo', 'insurance', 'aadhaar']);
    await call(p.token, 'POST', '/pilot/kyc/submit', { acceptedRules: true });
    await patchAdmin(admin, `/admin/kyc/${p.id}/reject`, {
      reason: 'Two documents need a retake',
      docs: [{ docId: 'dl', reason: 'Blurry' }, { docId: 'insurance', reason: 'Expired policy' }],
    });
    await put(p.token, '/pilot/kyc/documents/dl', DOC_BODY.dl!(p.id));
    let now = (await call(p.token, 'GET', '/pilot/kyc')).json().data;
    expect(now).toMatchObject({ status: 'rejected', rejectedDocs: ['insurance'] });
    await put(p.token, '/pilot/kyc/documents/insurance', DOC_BODY.insurance!(p.id));
    now = (await call(p.token, 'GET', '/pilot/kyc')).json().data;
    expect(now).toMatchObject({ status: 'pending', rejectedDocs: [] });

    // Approving marks every document approved.
    expect((await patchAdmin(admin, `/admin/kyc/${p.id}/approve`, { gender: 'male' })).statusCode).toBe(200);
    expect([...(await Pilot.findById(p.id).lean())!.kycDocs!].every((d) => d.status === 'approved')).toBe(true);
  });

  it('admin cannot approve while a required document is missing; pilots and riders cannot use admin KYC', async () => {
    const admin = await adminToken();
    const p = await newPilot();
    await put(p.token, '/pilot/onboarding/profile', PROFILE);
    await uploadAll(p, ['selfie']);
    await Pilot.updateOne({ _id: p.id }, { $set: { kycStatus: 'pending', kycSubmittedAt: new Date() } });
    const res = await patchAdmin(admin, `/admin/kyc/${p.id}/approve`, { gender: 'male' });
    expect(res.json().error.code).toBe('KYC_DOCS_MISSING');
    expect((await call(p.token, 'GET', '/admin/kyc/count')).statusCode).toBe(403);
    const r = await Rider.create({ ...DONE_PROFILE, phone: '9555500001' });
    const riderT = app.jwt.sign({ sub: String(r._id), typ: 'access' });
    expect((await call(riderT, 'POST', '/uploads/presign', { folder: 'kyc', contentType: 'image/jpeg' })).statusCode).toBe(403);
    expect((await call(p.token, 'POST', '/uploads/presign', { folder: 'kyc', contentType: 'text/html' })).statusCode).toBe(400);
  });

  it('auto pilots also need a commercial permit', async () => {
    const p = await newPilot();
    await put(p.token, '/pilot/onboarding/profile', { ...PROFILE, vehicleType: 'auto' });
    const s = (await call(p.token, 'GET', '/pilot/kyc')).json().data;
    expect(s.documents.find((d: { id: string }) => d.id === 'permit')).toMatchObject({ required: true });
    expect((await put(p.token, '/pilot/kyc/documents/permit', { key: key(p.id, 'pm'), meta: { expiry: FUTURE } })).statusCode).toBe(200);
  });
});

describe('pilot payout (optional)', () => {
  const put = (token: string, payload: object) =>
    app.inject({ method: 'PUT', url: '/api/v1/pilot/payout', headers: { authorization: `Bearer ${token}` }, payload });
  const BANK = {
    method: 'bank', holderName: 'Ravi Kumar', accountNumber: '123456789012', confirmAccountNumber: '123456789012', ifsc: 'sbin0001234',
  };

  it('stores the account number encrypted and only ever returns the last 4', async () => {
    const p = await newPilot();
    expect((await call(p.token, 'GET', '/pilot/payout')).json().data).toEqual({ set: false });
    expect((await put(p.token, { ...BANK, confirmAccountNumber: '123456789013' })).statusCode).toBe(400);
    expect((await put(p.token, { ...BANK, ifsc: 'BAD' })).statusCode).toBe(400);

    const res = await put(p.token, BANK);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ set: true, method: 'bank', accountLast4: '9012', ifsc: 'SBIN0001234' });
    expect(res.body).not.toContain('123456789012');
    expect((await call(p.token, 'GET', '/pilot/payout')).body).not.toContain('123456789012');

    const raw = (await Pilot.findById(p.id).lean())!.payout!;
    expect(raw.accountEnc).toMatch(/^v1\./);
    expect(JSON.stringify(raw)).not.toContain('123456789012');
    const { decryptSecret } = await import('../src/lib/secretBox.js');
    expect(decryptSecret(raw.accountEnc!)).toBe('123456789012');
  });

  it('switches to UPI without leaving bank fields behind, and can be removed', async () => {
    const p = await newPilot();
    await put(p.token, BANK);
    const upi = await put(p.token, { method: 'upi', upiId: 'Ravi@OKSBI' });
    expect(upi.json().data).toMatchObject({ method: 'upi', upiId: 'ravi@oksbi', accountLast4: null, ifsc: null });
    expect((await Pilot.findById(p.id).lean())!.payout!.accountEnc).toBeUndefined();
    expect((await put(p.token, { method: 'upi', upiId: 'nope' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/pilot/payout', headers: { authorization: `Bearer ${p.token}` } })).json().data).toEqual({ set: false });
  });
});

/* ───────────────────────── pilot cancel → new pilot ───────────────────────── */

describe('pilot cancels → rider automatically gets another pilot', () => {
  it('re-searches without the cancelling pilot, no fee, and the rider sees the new pilot card', async () => {
    const first = await onlinePilot('Ravi', 'TS03AB0001');
    const { rider, rideId } = await bookRide('bike');
    expect((await call(first.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: 'acc-1-xyz' })).statusCode).toBe(200);

    // Rider sees who is coming (never the pilot's phone).
    const view = (await call(rider, 'GET', `/rides/${rideId}`)).json().data;
    expect(view.pilot).toMatchObject({ name: 'Ravi', vehicleNumber: 'TS03AB0001', vehicleType: 'bike' });
    expect(JSON.stringify(view.pilot)).not.toMatch(/96\d{8}/);

    // Second pilot comes online, first cancels.
    const second = await onlinePilot('Kiran', 'TS03AB0002');
    expect((await call(first.token, 'POST', `/pilot/rides/${rideId}/cancel`, { reasonCode: 'other' })).statusCode).toBe(400); // "other" needs text
    const cancel = await call(first.token, 'POST', `/pilot/rides/${rideId}/cancel`, { reasonCode: 'vehicle_problem' });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().data.status).toBe('searching');

    const after = (await call(rider, 'GET', `/rides/${rideId}`)).json().data;
    expect(after).toMatchObject({ status: 'searching', reassigned: true, pilotId: null, pilot: null });
    const doc = await Ride.findById(rideId).lean();
    expect(doc?.platformRevenuePaise).toBe(0); // no cancellation fee for the rider
    expect((await Pilot.findById(first.id).lean())?.cancelCount).toBe(1);

    // The cancelling pilot is not offered the ride again; the second pilot is.
    expect((await call(first.token, 'GET', '/pilot/rides/offers')).json().data.items).toHaveLength(0);
    expect((await call(second.token, 'GET', '/pilot/rides/offers')).json().data.items.map((r: { id: string }) => r.id)).toContain(rideId);
    expect((await call(first.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: 'acc-2-xyz' })).statusCode).not.toBe(200);
    expect((await call(second.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: 'acc-3-xyz' })).statusCode).toBe(200);
    expect((await call(rider, 'GET', `/rides/${rideId}`)).json().data.pilot).toMatchObject({ name: 'Kiran' });
  });

  it('cannot cancel once the trip has started (support only)', async () => {
    const p = await onlinePilot('Ravi', 'TS03AB0003');
    const { rideId, otp } = await bookRide('bike');
    await call(p.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: 'acc-4-xyz' });
    await call(p.token, 'POST', `/pilot/rides/${rideId}/arrived`);
    expect((await call(p.token, 'POST', `/pilot/rides/${rideId}/start`, { otp, idempotencyKey: 'start-4-xyz' })).statusCode).toBe(200);
    const res = await call(p.token, 'POST', `/pilot/rides/${rideId}/cancel`, { reasonCode: 'vehicle_problem' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('RIDE_IN_PROGRESS');
  });
});

/* ───────────────────────── parcels: pay at pickup / drop ───────────────────────── */

describe('parcels: pay at pickup or pay at drop', () => {
  it('pay at pickup: pilot must confirm cash before starting; "sender refused" ends the request', async () => {
    const p = await onlinePilot('Ravi', 'TS03AB0004');
    const { rideId, otp } = await bookRide('parcel', 'pickup');
    expect((await Ride.findById(rideId).lean())?.payAt).toBe('pickup');
    await call(p.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: 'acc-5-xyz' });
    await call(p.token, 'POST', `/pilot/rides/${rideId}/arrived`);
    const noCash = await call(p.token, 'POST', `/pilot/rides/${rideId}/start`, { otp, idempotencyKey: 'start-5-xyz' });
    expect(noCash.json().error.code).toBe('CASH_FIRST');
    const ok = await call(p.token, 'POST', `/pilot/rides/${rideId}/start`, { otp, idempotencyKey: 'start-6-xyz', cashCollected: true });
    expect(ok.json().data.paymentStatus).toBe('paid');
    const done = await call(p.token, 'POST', `/pilot/rides/${rideId}/complete`, { idempotencyKey: 'done-5-xyz', collectedCash: false });
    expect(done.json().data).toMatchObject({ status: 'paid', paymentStatus: 'paid', paymentIssue: null });

    // Another parcel: sender refuses at pickup → request ends (no re-search).
    const p2 = await onlinePilot('Kiran', 'TS03AB0005');
    const second = await bookRide('parcel', 'pickup');
    const who = (await call(p.token, 'GET', '/pilot/rides/offers')).json().data.items.length ? p : p2;
    await call(who.token, 'POST', `/pilot/rides/${second.rideId}/accept`, { idempotencyKey: 'acc-6-xyz' });
    const refused = await call(who.token, 'POST', `/pilot/rides/${second.rideId}/cancel`, { reasonCode: 'sender_refused_payment' });
    expect(refused.json().data.status).toBe('cancelled_by_pilot');
  });

  it('pay at drop: "receiver didn\'t pay" completes the ride, flags it for ops, pilot owes no dues; pilot can call the sender', async () => {
    const admin = await adminToken();
    const p = await onlinePilot('Ravi', 'TS03AB0006');
    const { rideId, otp, riderPhone } = await bookRide('parcel', 'drop');
    await call(p.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: 'acc-7-xyz' });
    await call(p.token, 'POST', `/pilot/rides/${rideId}/arrived`);
    expect((await call(p.token, 'POST', `/pilot/rides/${rideId}/start`, { otp, idempotencyKey: 'start-7-xyz' })).statusCode).toBe(200);

    const contact = await call(p.token, 'GET', `/pilot/rides/${rideId}/sender-contact`);
    expect(contact.json().data).toEqual({ name: 'Sita Sender', phone: riderPhone });

    const done = await call(p.token, 'POST', `/pilot/rides/${rideId}/complete`, {
      idempotencyKey: 'done-7-xyz', collectedCash: false, notCollectedReason: 'receiver_refused',
    });
    expect(done.json().data).toMatchObject({ status: 'completed', paymentStatus: 'unpaid', paymentIssue: { code: 'receiver_refused' } });
    expect((await PilotWallet.findOne({ pilotId: p.id }).lean())?.duesPaise ?? 0).toBe(0);
    expect((await call(p.token, 'GET', `/pilot/rides/${rideId}/sender-contact`)).statusCode).toBe(409); // only while active

    const open = (await call(admin, 'GET', '/admin/rides/payment-issues')).json().data;
    expect(open.items.map((r: { id: string }) => r.id)).toEqual([rideId]);
    expect((await call(admin, 'POST', `/admin/rides/${rideId}/payment-issue/resolve`, { note: 'Sender paid by UPI' })).statusCode).toBe(200);
    expect((await call(admin, 'GET', '/admin/rides/payment-issues')).json().data.items).toHaveLength(0);
  });

  it('sender contact is parcel-only and only for the assigned pilot', async () => {
    const p = await onlinePilot('Ravi', 'TS03AB0007');
    const stranger = await onlinePilot('Kiran', 'TS03AB0008');
    const { rideId } = await bookRide('bike');
    const who = (await call(p.token, 'GET', '/pilot/rides/offers')).json().data.items.length ? p : stranger;
    const notWho = who === p ? stranger : p;
    await call(who.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: 'acc-8-xyz' });
    expect((await call(who.token, 'GET', `/pilot/rides/${rideId}/sender-contact`)).statusCode).toBe(403);
    expect((await call(notWho.token, 'GET', `/pilot/rides/${rideId}/sender-contact`)).statusCode).toBe(404);
  });

  it('rider contact: passenger rides, assigned pilot, pickup stages only; never in the ride payload', async () => {
    const p = await onlinePilot('Ravi', 'TS03AB0009');
    const stranger = await onlinePilot('Kiran', 'TS03AB0010');
    const { rideId, otp, riderPhone } = await bookRide('bike');
    const who = (await call(p.token, 'GET', '/pilot/rides/offers')).json().data.items.length ? p : stranger;
    const notWho = who === p ? stranger : p;
    await call(who.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: 'acc-9-xyz' });

    expect((await call(who.token, 'GET', `/pilot/rides/${rideId}/rider-contact`)).json().data).toEqual({ phone: riderPhone });
    expect((await call(notWho.token, 'GET', `/pilot/rides/${rideId}/rider-contact`)).statusCode).toBe(404);
    expect(JSON.stringify((await call(who.token, 'GET', `/pilot/rides/${rideId}`)).json().data)).not.toContain(riderPhone);

    await call(who.token, 'POST', `/pilot/rides/${rideId}/arrived`);
    expect((await call(who.token, 'GET', `/pilot/rides/${rideId}/rider-contact`)).statusCode).toBe(200);

    expect((await call(who.token, 'POST', `/pilot/rides/${rideId}/start`, { otp, idempotencyKey: 'start-9-xyz' })).statusCode).toBe(200);
    expect((await call(who.token, 'GET', `/pilot/rides/${rideId}/rider-contact`)).statusCode).toBe(409);

    // Parcels keep using sender-contact.
    const parcel = await bookRide('parcel', 'pickup');
    const pw = (await call(p.token, 'GET', '/pilot/rides/offers')).json().data.items.length ? p : stranger;
    await call(pw.token, 'POST', `/pilot/rides/${parcel.rideId}/accept`, { idempotencyKey: 'acc-10-xyz' });
    expect((await call(pw.token, 'GET', `/pilot/rides/${parcel.rideId}/rider-contact`)).statusCode).toBe(403);
  });
});
