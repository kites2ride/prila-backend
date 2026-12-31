import { Types } from 'mongoose';
import { beforeEach, describe, expect, it } from 'vitest';
import { configCache } from '../src/lib/cache.js';
import { City, ConfigSingleton, FareRule } from '../src/modules/app/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { Coupon } from '../src/modules/coupons/model.js';
import { LedgerEntry, PilotWallet } from '../src/modules/ledger/model.js';
import { ReferralRecord, ReferralSettings } from '../src/modules/referrals/model.js';
import { processRideCompletion } from '../src/modules/referrals/service.js';
import { Ride } from '../src/modules/rides/model.js';
import { AdminAuditLog } from '../src/modules/app/model.js';
import { app, DONE_PROFILE, setupTestApp } from './helpers.js';

setupTestApp();
beforeEach(async () => {
  await Promise.all([ReferralRecord.deleteMany({}), ReferralSettings.deleteMany({}), Pilot.syncIndexes(), Rider.syncIndexes(), Coupon.syncIndexes(), ReferralRecord.syncIndexes()]);
});

let seq = 0;
const PICKUP = { lat: 17.9689, lng: 79.5941, name: 'Hanamkonda Chowrasta' };
const DROP = { lat: 17.97, lng: 79.6, name: 'Warangal Fort' };
const CODE_RE = (prefix: string) => new RegExp(`^${prefix}[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5}$`);

/** Each call comes from its own IP so the per-IP rate limits do not interfere with the many calls in these tests. */
let ip = 0;
const call = (token: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: object) =>
  app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload, remoteAddress: `10.9.${(ip >> 8) & 255}.${ip++ & 255}` });

async function newPilot(extra: Record<string, unknown> = {}) {
  const p = await Pilot.create({ phone: `96${String(10_000_000 + seq++).slice(1)}`, status: 'active', ...extra });
  return { id: String(p._id), token: app.jwt.sign({ sub: String(p._id), typ: 'pilot' }) };
}
async function newRider(extra: Record<string, unknown> = {}) {
  const r = await Rider.create({ ...DONE_PROFILE, phone: `97${String(10_000_000 + seq++).slice(1)}`, ...extra });
  return { id: String(r._id), token: app.jwt.sign({ sub: String(r._id), typ: 'access' }) };
}
const gen = async (kind: 'pilot' | 'rider', token: string) =>
  (await call(token, 'POST', `/${kind}/referrals/generate`)).json().data.referralCode as string;

const PROFILE = { language: 'en', citySlug: 'warangal', vehicleType: 'bike', name: 'Ravi Kumar', dob: '1999-04-12', gender: 'male' };

describe('referral codes', () => {
  it('generates a well-formed, idempotent, unique code for pilots and riders', async () => {
    const p = await newPilot();
    const r = await newRider();
    const pc = await gen('pilot', p.token);
    const rc = await gen('rider', r.token);
    expect(pc).toMatch(CODE_RE('PRL'));
    expect(rc).toMatch(CODE_RE('PRC'));
    expect(await gen('pilot', p.token)).toBe(pc);
    expect(await gen('rider', r.token)).toBe(rc);
    const body = (await call(p.token, 'POST', '/pilot/referrals/generate')).json().data;
    expect(body.shareUrl).toContain(`ref=${pc}`);
    expect(body.shareMessageEn).toContain(pc);
    expect(body.shareMessageEn).toContain(body.shareUrl);
    expect(body.shareMessageTe).toContain(pc);
    expect(body.shareMessageTe).toContain(body.shareUrl);
    const codes = new Set<string>();
    for (let i = 0; i < 15; i++) codes.add(await gen('pilot', (await newPilot()).token));
    expect(codes.size).toBe(15);
  });

  it('/me: lazily creates the code for a code-less user (same response has share fields), then shape + stats, and never any PII or ids of invited users', async () => {
    const p = await newPilot();
    expect((await Pilot.findById(p.id).lean())?.referralCode ?? null).toBeNull();
    const first = (await call(p.token, 'GET', '/pilot/referrals/me')).json().data;
    expect(first).toMatchObject({
      referralCode: expect.stringMatching(CODE_RE('PRL')), requiredTrips: 10, rewardPaise: 10000,
      stats: { totalInvited: 0, pendingCount: 0, qualifiedCount: 0, totalEarnedPaise: 0 }, referrals: [],
    });
    expect(first.shareUrl).toContain(`ref=${first.referralCode}`);
    expect(first.shareMessageEn).toContain(first.referralCode);
    expect(first.shareMessageTe).toContain(first.referralCode);
    expect((await Pilot.findById(p.id).lean())?.referralCode).toBe(first.referralCode);
    // idempotent + race-safe
    const many = await Promise.all([1, 2, 3, 4, 5].map(() => call(p.token, 'GET', '/pilot/referrals/me')));
    for (const r of many) expect(r.json().data.referralCode).toBe(first.referralCode);
    const r = await newRider();
    const rme = (await call(r.token, 'GET', '/rider/referrals/me')).json().data;
    expect(rme.referralCode).toMatch(CODE_RE('PRC'));
    expect(rme.shareMessageEn).toContain(rme.referralCode);
  });

  it('new accounts created through OTP signup already have a code', async () => {
    for (const [appName, phone, Model, prefix] of [
      ['customer', '9123400001', Rider, 'PRC'],
      ['pilot', '9123400002', Pilot, 'PRL'],
    ] as const) {
      const rq = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/request', payload: { phone, app: appName } });
      const v = await app.inject({
        method: 'POST', url: '/api/v1/auth/otp/verify', payload: { phone, app: appName, code: rq.json().data.debugCode },
      });
      expect(v.statusCode).toBe(200);
      const doc = await (Model as typeof Rider).findOne({ phone: { $regex: `${phone}$` } }).lean();
      expect(doc?.referralCode).toMatch(CODE_RE(prefix));
    }
  });

  it('generate stays idempotent with no body, and with an empty body + content-type json', async () => {
    const p = await newPilot();
    const r = await newRider();
    for (const [kind, tok, prefix] of [['pilot', p.token, 'PRL'], ['rider', r.token, 'PRC']] as const) {
      const a = await app.inject({
        method: 'POST', url: `/api/v1/${kind}/referrals/generate`,
        headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, payload: '',
        remoteAddress: `10.8.0.${ip++ & 255}`,
      });
      expect(a.statusCode).toBe(200);
      const code = a.json().data.referralCode;
      expect(code).toMatch(CODE_RE(prefix));
      const b = await call(tok, 'POST', `/${kind}/referrals/generate`);
      expect(b.statusCode).toBe(200);
      expect(b.json().data.referralCode).toBe(code);
    }
  });

  it('/me: stats + invited list, and never any PII or ids of invited users', async () => {
    const p = await newPilot();
    const code = (await call(p.token, 'GET', '/pilot/referrals/me')).json().data.referralCode as string;
    const friend = await newPilot({ name: 'Lakshmi Devi', phone: '9611122233' });
    expect((await call(friend.token, 'POST', '/pilot/referrals/apply', { referralCode: code })).statusCode).toBe(200);
    const me = (await call(p.token, 'GET', '/pilot/referrals/me')).json().data;
    expect(me.referralCode).toBe(code);
    expect(me.stats).toMatchObject({ totalInvited: 1, pendingCount: 1, qualifiedCount: 0, totalEarnedPaise: 0 });
    expect(me.referrals).toEqual([
      { name: 'Lakshmi', status: 'PENDING', completedTripsCount: 0, requiredTrips: 10, createdAt: expect.any(String) },
    ]);
    const raw = JSON.stringify(me);
    expect(raw).not.toContain('9611122233');
    expect(raw).not.toContain(friend.id);
    expect(raw).not.toContain('Devi');
  });
});

describe('apply: first-time only, strict validation', () => {
  it('rejects unknown, own, cross-type codes; normalizes case and spaces', async () => {
    const referrer = await newPilot();
    const code = await gen('pilot', referrer.token);
    const me = await newPilot();
    const own = await gen('pilot', me.token);
    const bad = await call(me.token, 'POST', '/pilot/referrals/apply', { referralCode: 'PRLZZZZZ' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('INVALID_REFERRAL_CODE');
    const self = await call(me.token, 'POST', '/pilot/referrals/apply', { referralCode: own });
    expect(self.statusCode).toBe(400);
    expect(self.json().error.code).toBe('SELF_REFERRAL');
    // A pilot code cannot be redeemed by a rider, nor a rider code by a pilot.
    const rider = await newRider();
    expect((await call(rider.token, 'POST', '/rider/referrals/apply', { referralCode: code })).json().error.code).toBe('INVALID_REFERRAL_CODE');
    const riderCode = await gen('rider', (await newRider()).token);
    expect((await call(me.token, 'POST', '/pilot/referrals/apply', { referralCode: riderCode })).json().error.code).toBe('INVALID_REFERRAL_CODE');
    // Lowercase + spaces work.
    const ok = await call(me.token, 'POST', '/pilot/referrals/apply', { referralCode: `  ${code.toLowerCase()} ` });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toEqual({ referralCode: code, status: 'PENDING' });
    expect((await Pilot.findById(me.id).lean())?.referredByCode).toBe(code);
    // A second, different code is refused; the same code again is a harmless no-op.
    const other = await gen('pilot', (await newPilot()).token);
    expect((await call(me.token, 'POST', '/pilot/referrals/apply', { referralCode: other })).json().error.code).toBe('ALREADY_REFERRED');
    expect((await call(me.token, 'POST', '/pilot/referrals/apply', { referralCode: code })).statusCode).toBe(200);
    expect(await ReferralRecord.countDocuments({ referredUserId: me.id })).toBe(1);
  });

  it('canApplyReferral + referredByCode on all five endpoints, ALREADY_REFERRED vs ALREADY_ONBOARDED 400s', async () => {
    const states = async (kind: 'pilot' | 'rider', token: string) => {
      const urls = kind === 'pilot' ? ['/pilot/profile', '/pilot/referrals/me'] : ['/rider/profile', '/rider/wallet', '/rider/referrals/me'];
      const out = [];
      for (const u of urls) {
        const res = await call(token, 'GET', u);
        expect(res.statusCode, u).toBe(200);
        const d = res.json().data;
        out.push({ referredByCode: d.referredByCode, canApplyReferral: d.canApplyReferral });
      }
      return out;
    };
    const all = (list: Array<{ referredByCode: unknown; canApplyReferral: unknown }>, v: object) => list.forEach((x) => expect(x).toEqual(v));

    for (const kind of ['pilot', 'rider'] as const) {
      const code = await gen(kind, (await (kind === 'pilot' ? newPilot() : newRider())).token);
      const u = await (kind === 'pilot' ? newPilot() : newRider());
      all(await states(kind, u.token), { referredByCode: null, canApplyReferral: true });
      expect((await call(u.token, 'POST', `/${kind}/referrals/apply`, { referralCode: code })).statusCode).toBe(200);
      all(await states(kind, u.token), { referredByCode: code, canApplyReferral: false });
      // identical code: 200 no-op; different code: 400 ALREADY_REFERRED
      expect((await call(u.token, 'POST', `/${kind}/referrals/apply`, { referralCode: code })).statusCode).toBe(200);
      const other = await gen(kind, (await (kind === 'pilot' ? newPilot() : newRider())).token);
      const diff = await call(u.token, 'POST', `/${kind}/referrals/apply`, { referralCode: other });
      expect(diff.statusCode).toBe(400);
      expect(diff.json().error.code).toBe('ALREADY_REFERRED');

      // window passed, no code saved: false + ALREADY_ONBOARDED
      const late = await (kind === 'pilot' ? newPilot({ kycStatus: 'pending', onboardingCompleted: true }) : newRider({ onboardingCompleted: true }));
      all(await states(kind, late.token), { referredByCode: null, canApplyReferral: false });
      const res = await call(late.token, 'POST', `/${kind}/referrals/apply`, { referralCode: code });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('ALREADY_ONBOARDED');
    }
    // A rider with a past ride is outside the window too.
    const veteran = await newRider();
    await Ride.collection.insertOne({ riderId: new Types.ObjectId(veteran.id), status: 'cancelled_by_rider', createdAt: new Date() });
    all(await states('rider', veteran.token), { referredByCode: null, canApplyReferral: false });
  });

  it('pilot: profile PUT validates strictly, re-saving the same code is fine, and KYC submit closes the door', async () => {
    const code = await gen('pilot', (await newPilot()).token);
    const p = await newPilot();
    const put = (payload: object) => call(p.token, 'PUT', '/pilot/onboarding/profile', payload);
    const bad = await put({ ...PROFILE, referralCode: 'PRLNOPE1' });
    expect(bad.json().error.code).toBe('INVALID_REFERRAL_CODE');
    expect((await Pilot.findById(p.id).lean())?.name).toBeUndefined(); // nothing was saved
    const ownCode = await gen('pilot', p.token);
    expect((await put({ ...PROFILE, referralCode: ownCode })).json().error.code).toBe('SELF_REFERRAL');
    expect((await put({ ...PROFILE, referralCode: code.toLowerCase() })).statusCode).toBe(200);
    expect((await put({ ...PROFILE, name: 'Ravi K', referralCode: code })).statusCode).toBe(200); // same code: no-op
    expect((await put(PROFILE)).statusCode).toBe(200); // omitting it never removes it
    expect(await ReferralRecord.countDocuments({ referredUserId: p.id })).toBe(1);
    const diff = await gen('pilot', (await newPilot()).token);
    expect((await put({ ...PROFILE, referralCode: diff })).json().error.code).toBe('ALREADY_REFERRED');
    // After KYC documents are submitted the pilot is onboarded (flag), even for a brand new code on /apply.
    await Pilot.updateOne({ _id: p.id }, { $set: { onboardingCompleted: true } });
    const late = await newPilot({ kycStatus: 'pending', onboardingCompleted: true });
    expect((await call(late.token, 'POST', '/pilot/referrals/apply', { referralCode: code })).json().error.code).toBe('ALREADY_ONBOARDED');
    // Lazy check: an existing pilot already past not_started is onboarded without the flag.
    const old = await newPilot({ kycStatus: 'approved' });
    expect((await call(old.token, 'POST', '/pilot/referrals/apply', { referralCode: code })).json().error.code).toBe('ALREADY_ONBOARDED');
  });

  it('rider: PATCH /rider/profile referral is strict; first ride request (or any past ride) closes the door', async () => {
    const code = await gen('rider', (await newRider()).token);
    const r = await newRider({ name: undefined, gender: 'unspecified', dob: null });
    const patch = (payload: object) => call(r.token, 'PATCH', '/rider/profile', payload);
    expect((await patch({ name: 'Sita Devi', referralCode: 'PRCNOPE1' })).json().error.code).toBe('INVALID_REFERRAL_CODE');
    expect((await Rider.findById(r.id).lean())?.name).toBeUndefined();
    expect((await patch({ name: 'Sita Devi', referralCode: code.toLowerCase() })).statusCode).toBe(200);
    expect((await patch({ name: 'Sita Devi', referralCode: code })).statusCode).toBe(200);
    expect((await Rider.findById(r.id).lean())?.referredByCode).toBe(code);
    const other = await gen('rider', (await newRider()).token);
    expect((await patch({ referralCode: other })).json().error.code).toBe('ALREADY_REFERRED');

    // Lazy check: a rider with any ride is already onboarded.
    const veteran = await newRider();
    await Ride.collection.insertOne({ riderId: new Types.ObjectId(veteran.id), status: 'cancelled_by_rider', createdAt: new Date() });
    expect((await call(veteran.token, 'POST', '/rider/referrals/apply', { referralCode: code })).json().error.code).toBe('ALREADY_ONBOARDED');
    const flagged = await newRider({ onboardingCompleted: true });
    expect((await call(flagged.token, 'POST', '/rider/referrals/apply', { referralCode: code })).json().error.code).toBe('ALREADY_ONBOARDED');
  });
});

/* ───────────── qualification ───────────── */

async function fares() {
  const city = (await City.findOne())!;
  await FareRule.findOneAndUpdate(
    { cityId: city._id, serviceType: 'bike' },
    {
      cityId: city._id, serviceType: 'bike', version: 1, baseFarePaise: 5000, perKmPaise: 0, perMinutePaise: 0,
      minimumFarePaise: 5000, nightMultiplier: 1, surgeMultiplier: 1, waitingPerMinutePaise: 0,
      cancellationFeePaise: 0, platformFeePaise: 0,
    },
    { upsert: true },
  );
  return city;
}

async function seedPaidRide(riderId: string, pilotId: string) {
  const pt = { type: 'Point' as const, coordinates: [79.5941, 17.9689] };
  const ride = await Ride.create({
    status: 'paid', paymentStatus: 'paid', paymentMethod: 'cash', riderId: new Types.ObjectId(riderId), pilotId: new Types.ObjectId(pilotId),
    serviceType: 'bike', quoteId: `q-${seq++}`, pickup: { name: 'A', location: pt },
    drop: { name: 'B', location: { ...pt, coordinates: [79.6, 17.97] } }, distanceM: 1000, durationSec: 300, fareTotalPaise: 5000,
  } as never);
  return String(ride._id);
}

describe('customer referral: 1 trip -> QUALIFIED -> CREDITED with two private coupons', () => {
  it('end to end through a real ride completion; coupons are private to their owner', async () => {
    const city = await fares();
    const cfgDoc = await ConfigSingleton.findOne({ key: 'app_config_customer' });
    await ConfigSingleton.updateOne({ key: 'app_config_customer' }, { $set: { value: { ...(cfgDoc!.value as object), couponsEnabled: true } } });
    configCache.clear();
    const referrer = await newRider();
    const code = await gen('rider', referrer.token);
    const friend = await newRider();
    expect((await call(friend.token, 'POST', '/rider/referrals/apply', { referralCode: code })).statusCode).toBe(200);

    const pilot = await newPilot({ name: 'Ravi', vehicleType: 'bike', vehicleNumber: 'TS03AB9999', kycStatus: 'approved', cityId: city._id, photoKey: 'kyc/x/selfie.jpg' });
    expect((await call(pilot.token, 'POST', '/pilot/online', { online: true, lat: PICKUP.lat, lng: PICKUP.lng })).statusCode).toBe(200);
    const est = await call(friend.token, 'POST', '/rides/estimate', { serviceType: 'bike', pickup: PICKUP, drop: DROP, cityId: String(city._id) });
    const book = await call(friend.token, 'POST', '/rides', { quoteId: est.json().data.quoteId, idempotencyKey: `book-${seq++}-ref`, paymentMethod: 'cash' });
    expect(book.statusCode).toBe(200);
    const rideId = book.json().data.id as string;
    // Booking closes the first-time window.
    const booked = await Rider.findById(friend.id).lean();
    expect(booked?.onboardingCompleted).toBe(true);
    expect(booked?.lastRideAt).toEqual((await Ride.findById(rideId).lean())?.createdAt); // win-back nudge reads this
    expect((await ReferralRecord.findOne({ referredUserId: friend.id }).lean())?.status).toBe('PENDING');

    await call(pilot.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: `acc-${seq++}-ref` });
    await call(pilot.token, 'POST', `/pilot/rides/${rideId}/arrived`);
    await call(pilot.token, 'POST', `/pilot/rides/${rideId}/start`, { otp: book.json().data.startOtp, idempotencyKey: `st-${seq++}-ref` });
    const done = await call(pilot.token, 'POST', `/pilot/rides/${rideId}/complete`, { idempotencyKey: `dn-${seq++}-ref` });
    expect(done.statusCode, done.body).toBe(200);

    const rec = await ReferralRecord.findOne({ referredUserId: friend.id }).lean();
    expect(rec).toMatchObject({ status: 'CREDITED', completedTripsCount: 1, requiredTrips: 1, rewardPaise: 3000 });
    const coupons = await Coupon.find({ issueKey: new RegExp(`^referral:${rec!._id}:`) }).lean();
    expect(coupons).toHaveLength(2);
    expect(coupons.map((c) => String(c.ownerRiderId)).sort()).toEqual([referrer.id, friend.id].sort());
    for (const c of coupons) {
      expect(c).toMatchObject({
        isPublic: false, discountType: 'flat', discountValue: 3000, minFarePaise: 0, maxTotalUses: 1, maxUsesPerUser: 1,
        title: 'Referral Reward - ₹30 Off',
      });
      expect(c.code).toMatch(/^REF[A-Z0-9]{8}$/);
      expect(c.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    }
    // The referrer's coupon works for the referrer, never for another rider, and is listed only for its owner.
    const mine = coupons.find((c) => String(c.ownerRiderId) === referrer.id)!;
    const validate = (token: string) =>
      call(token, 'POST', '/coupons/validate', { code: mine.code, serviceType: 'bike', farePaise: 10000, paymentMethod: 'cash', cityId: String(city._id) });
    expect((await validate(referrer.token)).statusCode).toBe(200);
    const stranger = await newRider();
    const denied = await validate(stranger.token);
    expect(denied.statusCode).toBe(400);
    expect(denied.json().error.code).toBe('COUPON_INVALID');
    const avail = await call(referrer.token, 'GET', `/coupons/available?serviceType=bike&cityId=${city._id}`);
    expect(JSON.stringify(avail.json())).toContain(mine.code); // the owner sees it at checkout
    const strangerAvail = await call(stranger.token, 'GET', `/coupons/available?serviceType=bike&cityId=${city._id}`);
    expect(JSON.stringify(strangerAvail.json())).not.toContain(mine.code);

    // Referrer's /me: qualified, earned.
    const me = (await call(referrer.token, 'GET', '/rider/referrals/me')).json().data;
    expect(me.stats).toEqual({ totalInvited: 1, pendingCount: 0, qualifiedCount: 1, totalEarnedPaise: 3000 });

    // Replaying completion neither re-counts nor re-issues.
    await processRideCompletion(rideId);
    await processRideCompletion(rideId);
    expect((await ReferralRecord.findById(rec!._id).lean())?.completedTripsCount).toBe(1);
    expect(await Coupon.countDocuments({ issueKey: new RegExp(`^referral:${rec!._id}:`) })).toBe(2);
  });
});

describe('pilot referral: approved KYC AND 10 trips, wallet credited exactly once', () => {
  it('10th trip with KYC pending stays PENDING; approval qualifies; replays never double count or credit', async () => {
    const referrer = await newPilot();
    const code = await gen('pilot', referrer.token);
    const friend = await newPilot({ name: 'Ravi', kycStatus: 'pending', onboardingCompleted: true });
    await ReferralRecord.create({
      userType: 'PILOT', referrerUserId: referrer.id, referredUserId: friend.id, codeUsed: code, requiredTrips: 10, rewardPaise: 10000,
    });
    const rider = await newRider();
    const rides: string[] = [];
    for (let i = 0; i < 9; i++) rides.push(await seedPaidRide(rider.id, friend.id));
    for (const id of rides) await processRideCompletion(id);
    await processRideCompletion(rides[0]!); // replay: ignored
    expect(await ReferralRecord.findOne({ referredUserId: friend.id }).lean()).toMatchObject({ status: 'PENDING', completedTripsCount: 9 });

    const tenth = await seedPaidRide(rider.id, friend.id);
    await processRideCompletion(tenth);
    expect(await ReferralRecord.findOne({ referredUserId: friend.id }).lean()).toMatchObject({ status: 'PENDING', completedTripsCount: 10 });
    expect(await LedgerEntry.countDocuments({ pilotId: referrer.id })).toBe(0);

    // Admin approves KYC -> re-evaluated -> QUALIFIED -> CREDITED.
    await Pilot.updateOne({ _id: friend.id }, { $set: { kycStatus: 'pending', vehicleType: 'bike' } });
    const { reevaluatePilotReferral } = await import('../src/modules/referrals/service.js');
    await Pilot.updateOne({ _id: friend.id }, { $set: { kycStatus: 'approved' } });
    await Promise.all([reevaluatePilotReferral(friend.id), reevaluatePilotReferral(friend.id)]);
    await processRideCompletion(tenth);
    const rec = await ReferralRecord.findOne({ referredUserId: friend.id }).lean();
    expect(rec).toMatchObject({ status: 'CREDITED', completedTripsCount: 10 });
    expect(rec!.qualifiedAt).toBeTruthy();
    expect(rec!.creditedAt).toBeTruthy();
    const wallet = await PilotWallet.findOne({ pilotId: referrer.id }).lean();
    expect(wallet?.balancePaise).toBe(10000);
    expect(await LedgerEntry.countDocuments({ pilotId: referrer.id, idempotencyKey: `referral:${rec!._id}` })).toBe(1);
    // More trips after crediting change nothing.
    await processRideCompletion(await seedPaidRide(rider.id, friend.id));
    expect((await PilotWallet.findOne({ pilotId: referrer.id }).lean())?.balancePaise).toBe(10000);

    const me = (await call(referrer.token, 'GET', '/pilot/referrals/me')).json().data;
    expect(me.stats).toEqual({ totalInvited: 1, pendingCount: 0, qualifiedCount: 1, totalEarnedPaise: 10000 });
    expect(me.referrals[0]).toMatchObject({ status: 'CREDITED', completedTripsCount: 10, requiredTrips: 10 });
  });

  it('cancelled rides do not count', async () => {
    const referrer = await newPilot();
    const code = await gen('pilot', referrer.token);
    const friend = await newPilot({ kycStatus: 'approved' });
    await ReferralRecord.create({
      userType: 'PILOT', referrerUserId: referrer.id, referredUserId: friend.id, codeUsed: code, requiredTrips: 10, rewardPaise: 10000,
    });
    const id = await seedPaidRide((await newRider()).id, friend.id);
    await Ride.updateOne({ _id: id }, { $set: { status: 'cancelled_by_pilot' } });
    await processRideCompletion(id);
    expect((await ReferralRecord.findOne({ referredUserId: friend.id }).lean())?.completedTripsCount).toBe(0);
  });
});

describe('anti-farming: referrer and referred user on the same ride never count', () => {
  it('customer record: the referrer\'s own pilot account driving the referred rider is not counted; a stranger pilot is', async () => {
    const tenDigits = `98${String(10_000_000 + seq++).slice(0)}`; // a real 10-digit mobile number
    const referrer = await newRider({ phone: tenDigits });
    const code = await gen('rider', referrer.token);
    const friend = await newRider();
    await call(friend.token, 'POST', '/rider/referrals/apply', { referralCode: code });
    // The referrer also drives for Prila: same human, so the same number on a Pilot account (stored with +91).
    const ownPilot = await newPilot({ phone: `+91${tenDigits}` });
    const farmed = await seedPaidRide(friend.id, ownPilot.id);
    await processRideCompletion(farmed);
    await processRideCompletion(farmed);
    expect((await ReferralRecord.findOne({ referredUserId: friend.id }).lean())).toMatchObject({ status: 'PENDING', completedTripsCount: 0 });

    const stranger = await newPilot();
    await processRideCompletion(await seedPaidRide(friend.id, stranger.id));
    expect((await ReferralRecord.findOne({ referredUserId: friend.id }).lean())?.completedTripsCount).toBe(1);
  });

  it('customer record: the referred rider\'s own pilot account (self-ride) is not counted', async () => {
    const referrer = await newRider();
    const code = await gen('rider', referrer.token);
    const friend = await newRider();
    await call(friend.token, 'POST', '/rider/referrals/apply', { referralCode: code });
    const friendPhone = (await Rider.findById(friend.id).lean())!.phone;
    const friendsPilot = await newPilot({ phone: friendPhone });
    await processRideCompletion(await seedPaidRide(friend.id, friendsPilot.id));
    expect((await ReferralRecord.findOne({ referredUserId: friend.id }).lean())?.completedTripsCount).toBe(0);
  });

  it('pilot record: the referrer pilot riding with the referred pilot (via their rider account) is not counted; a stranger rider is', async () => {
    const referrer = await newPilot();
    const code = await gen('pilot', referrer.token);
    const friend = await newPilot({ kycStatus: 'approved' });
    await ReferralRecord.create({
      userType: 'PILOT', referrerUserId: referrer.id, referredUserId: friend.id, codeUsed: code, requiredTrips: 10, rewardPaise: 10000,
    });
    const referrerPhone = (await Pilot.findById(referrer.id).lean())!.phone;
    const referrerAsRider = await newRider({ phone: referrerPhone });
    await processRideCompletion(await seedPaidRide(referrerAsRider.id, friend.id));
    expect((await ReferralRecord.findOne({ referredUserId: friend.id }).lean())?.completedTripsCount).toBe(0);

    await processRideCompletion(await seedPaidRide((await newRider()).id, friend.id));
    expect((await ReferralRecord.findOne({ referredUserId: friend.id }).lean())?.completedTripsCount).toBe(1);
  });
});

/* ───────────── ReferralSettings: seed, public config, admin, disabled, coupons ───────────── */

async function adminToken() {
  const login = await app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' }, remoteAddress: `10.8.0.${ip++ & 255}` });
  return login.json().data.accessToken as string;
}
const DEFAULTS = {
  enabled: true, riderRequiredTrips: 1, riderRewardAmount: 3000, riderCouponValidityDays: 30,
  pilotRequiredTrips: 10, pilotRewardAmount: 10000,
};

describe('referral settings: defaults, public config, admin', () => {
  it('lazily creates the default singleton on a fresh DB, and seeding is idempotent', async () => {
    expect(await ReferralSettings.countDocuments()).toBe(0);
    const { ensureReferralSettings } = await import('../src/modules/referrals/settings.js');
    await Promise.all([ensureReferralSettings(), ensureReferralSettings()]);
    const docs = await ReferralSettings.find().lean();
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ _id: 'default', ...DEFAULTS });
    await ensureReferralSettings();
    expect(await ReferralSettings.countDocuments()).toBe(1);
  });

  it('a legacy doc with riderDiscountPercentage reads fine and ensureReferralSettings $unsets it', async () => {
    await ReferralSettings.collection.insertOne({ _id: 'default' as never, enabled: true, riderRequiredTrips: 1, riderRewardAmount: 3000, riderDiscountPercentage: 10, riderCouponValidityDays: 30, pilotRequiredTrips: 10, pilotRewardAmount: 10000 });
    const res = await app.inject({ method: 'GET', url: '/api/v1/public/referral-config' });
    expect(res.json().data).toEqual({ enabled: true, riderRequiredTrips: 1, riderRewardAmount: 30, pilotRequiredTrips: 10, pilotRewardAmount: 100 });
    const { ensureReferralSettings } = await import('../src/modules/referrals/settings.js');
    await ensureReferralSettings();
    await ensureReferralSettings();
    expect(await ReferralSettings.collection.findOne({ _id: 'default' as never })).not.toHaveProperty('riderDiscountPercentage');
  });

  it('public config: unauthenticated, cache header, rupee conversion, no admin fields', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/public/referral-config' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    expect(res.json().data).not.toHaveProperty('riderDiscountPercentage');
    expect(res.json()).toEqual({
      ok: true,
      data: { enabled: true, riderRequiredTrips: 1, riderRewardAmount: 30, pilotRequiredTrips: 10, pilotRewardAmount: 100 },
    });
  });

  it('admin GET/PUT: auth required, validation, saves, audit log, and public config follows', async () => {
    const url = '/api/v1/admin/settings/referrals';
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    expect((await app.inject({ method: 'PUT', url, payload: DEFAULTS })).statusCode).toBe(401);
    const rider = await newRider();
    expect((await call(rider.token, 'GET', '/admin/settings/referrals')).statusCode).toBe(403);

    const token = await adminToken();
    const get = await call(token, 'GET', '/admin/settings/referrals');
    expect(get.statusCode).toBe(200);
    expect(get.json().data).toMatchObject(DEFAULTS);
    expect(get.json().data).toHaveProperty('updatedByAdminId');
    expect(get.json().data).not.toHaveProperty('riderDiscountPercentage');

    for (const bad of [
      { riderRequiredTrips: 0 }, { riderRewardAmount: -5 },
      { riderRewardAmount: 30.5 }, { pilotRequiredTrips: 100000 }, { riderCouponValidityDays: 0 }, { pilotRewardAmount: 0 }, { enabled: 'yes' },
    ]) {
      const r = await call(token, 'PUT', '/admin/settings/referrals', { ...DEFAULTS, ...bad });
      expect(r.statusCode, JSON.stringify(bad)).toBe(400);
      expect(r.json().ok).toBe(false);
    }
    expect((await call(token, 'GET', '/admin/settings/referrals')).json().data).toMatchObject(DEFAULTS);

    const next = { enabled: true, riderRequiredTrips: 2, riderRewardAmount: 5000, riderCouponValidityDays: 45, pilotRequiredTrips: 5, pilotRewardAmount: 20000 };
    // A stale admin tab still sending the removed legacy field is tolerated (ignored), not a 400.
    const put = await call(token, 'PUT', '/admin/settings/referrals', { ...next, riderDiscountPercentage: 20 });
    expect(put.statusCode, put.body).toBe(200);
    expect(put.json().data).toMatchObject(next);
    expect(put.json().data).not.toHaveProperty('riderDiscountPercentage');
    expect(put.json().data.updatedByAdminId).toBeTruthy();
    expect(put.json().data.updatedAt).toBeTruthy();
    expect((await call(token, 'GET', '/admin/settings/referrals')).json().data).toMatchObject(next);
    const audit = await AdminAuditLog.findOne({ action: 'referral_settings.update' }).lean();
    expect(audit).toBeTruthy();
    expect(audit!.after).toMatchObject(next);
    expect((await app.inject({ method: 'GET', url: '/api/v1/public/referral-config' })).json().data).toEqual({
      enabled: true, riderRequiredTrips: 2, riderRewardAmount: 50, pilotRequiredTrips: 5, pilotRewardAmount: 200,
    });
    // The /me payload reads the live settings too.
    const me = (await call((await newPilot()).token, 'GET', '/pilot/referrals/me')).json().data;
    expect(me).toMatchObject({ requiredTrips: 5, rewardPaise: 20000 });
  });

  it('REFERRALS_DISABLED: applying a code is a 400; re-saving the already-saved code is not; no payout while off', async () => {
    const referrer = await newRider();
    const code = await gen('rider', referrer.token);
    await ReferralSettings.updateOne({ _id: 'default' }, { $set: { enabled: false } }, { upsert: true });
    const friend = await newRider();
    const r = await call(friend.token, 'POST', '/rider/referrals/apply', { referralCode: code });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('REFERRALS_DISABLED');
    const prof = await call(friend.token, 'PATCH', '/rider/profile', { name: 'Sita', referralCode: code });
    expect(prof.statusCode).toBe(400);
    expect(prof.json().error.code).toBe('REFERRALS_DISABLED');
    expect(await ReferralRecord.countDocuments()).toBe(0);
    const pilot = await newPilot();
    const pr = await call(pilot.token, 'POST', '/pilot/referrals/apply', { referralCode: 'PRL00000' });
    expect(pr.json().error.code).toBe('REFERRALS_DISABLED');
    expect((await app.inject({ method: 'GET', url: '/api/v1/public/referral-config' })).json().data.enabled).toBe(false);

    // Re-enabled: the same call works.
    await ReferralSettings.updateOne({ _id: 'default' }, { $set: { enabled: true } });
    expect((await call(friend.token, 'POST', '/rider/referrals/apply', { referralCode: code })).statusCode).toBe(200);
    // Switched off again: re-sending the saved code stays a harmless no-op, but trips earned while off are not paid.
    await ReferralSettings.updateOne({ _id: 'default' }, { $set: { enabled: false } });
    expect((await call(friend.token, 'POST', '/rider/referrals/apply', { referralCode: code })).statusCode).toBe(200);
    const driver = await newPilot();
    await processRideCompletion(await seedPaidRide(friend.id, driver.id));
    expect(await ReferralRecord.findOne({ referredUserId: friend.id }).lean()).toMatchObject({ status: 'PENDING', completedTripsCount: 1 });
    expect(await Coupon.countDocuments()).toBe(0);
  });
});

describe('referral coupons from live settings', () => {
  it('issues flat coupons from live settings, is single-use + owner-private, never exceeds the fare, and is idempotent', async () => {
    const city = await fares();
    const cfgDoc = await ConfigSingleton.findOne({ key: 'app_config_customer' });
    await ConfigSingleton.updateOne({ key: 'app_config_customer' }, { $set: { value: { ...(cfgDoc!.value as object), couponsEnabled: true } } });
    configCache.clear();
    await ReferralSettings.create({ _id: 'default', riderRewardAmount: 5000, riderCouponValidityDays: 7, riderRequiredTrips: 1 });
    const referrer = await newRider();
    const code = await gen('rider', referrer.token);
    const friend = await newRider();
    expect((await call(friend.token, 'POST', '/rider/referrals/apply', { referralCode: code })).statusCode).toBe(200);
    const driver = await newPilot();
    const ride = await seedPaidRide(friend.id, driver.id);
    await Promise.all([processRideCompletion(ride), processRideCompletion(ride)]);
    await processRideCompletion(ride);

    const rec = await ReferralRecord.findOne({ referredUserId: friend.id }).lean();
    expect(rec).toMatchObject({ status: 'CREDITED', completedTripsCount: 1 });
    const coupons = await Coupon.find({ issueKey: new RegExp(`^referral:${rec!._id}:`) }).lean();
    expect(coupons).toHaveLength(2);
    expect(coupons.map((c) => String(c.ownerRiderId)).sort()).toEqual([referrer.id, friend.id].sort());
    for (const c of coupons) {
      expect(c).toMatchObject({
        title: 'Referral Reward - ₹50 Off', discountType: 'flat', discountValue: 5000,
        minFarePaise: 0, maxTotalUses: 1, maxUsesPerUser: 1, isPublic: false, isActive: true,
      });
      const ms = c.expiresAt!.getTime() - Date.now();
      expect(ms).toBeGreaterThan(6.9 * 86_400_000);
      expect(ms).toBeLessThan(7.1 * 86_400_000);
    }
    expect(await Coupon.countDocuments()).toBe(2);

    const mine = coupons.find((c) => String(c.ownerRiderId) === referrer.id)!;
    const validate = (token: string, farePaise: number) =>
      call(token, 'POST', '/coupons/validate', { code: mine.code, serviceType: 'bike', farePaise, paymentMethod: 'cash', cityId: String(city._id) });
    expect(mine).not.toHaveProperty('maxDiscountPaise');
    const big = (await validate(referrer.token, 100000)).json().data; // flat Rs50 off a Rs1000 fare
    expect(big.discountPaise).toBe(5000);
    expect(big.finalFarePaise).toBe(95000);
    const small = (await validate(referrer.token, 4000)).json().data; // fare below the coupon: discount capped at the fare
    expect(small.discountPaise).toBeLessThanOrEqual(4000);
    expect(small.finalFarePaise).toBeGreaterThanOrEqual(0);
    expect((await validate(friend.token, 10000)).json().error.code).toBe('COUPON_INVALID'); // the friend's own coupon has a different code
    expect((await validate((await newRider()).token, 10000)).json().error.code).toBe('COUPON_INVALID');

    // Single use: once reserved/used it cannot be used again.
    await Coupon.updateOne({ _id: mine._id }, { $set: { usedCount: 1 } });
    expect((await validate(referrer.token, 10000)).json().error.code).toBe('COUPON_EXHAUSTED');
  });
});
