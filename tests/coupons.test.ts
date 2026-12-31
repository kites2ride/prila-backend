import { afterEach, describe, expect, it, vi } from 'vitest';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { City, ConfigSingleton, FareRule } from '../src/modules/app/model.js';
import { configCache } from '../src/lib/cache.js';
import { Ride, RideQuote } from '../src/modules/rides/model.js';
import { Coupon, CouponRedemption } from '../src/modules/coupons/model.js';
import { PilotWallet } from '../src/modules/ledger/model.js';
import { computeCouponDiscount, ensureDefaultCoupons, evaluateCoupon, istWeekday } from '../src/modules/coupons/service.js';
import { sweepStaleRides } from '../src/modules/rides/sweeper.js';

setupTestApp();

const PICKUP = { lat: 17.9689, lng: 79.5941, name: 'Habsiguda' };
const DROP = { lat: 17.99, lng: 79.61, name: 'Hanamkonda' };

/** Users are created directly (OTP requests are rate limited to 10/min per IP, and this file needs many riders). */
async function login(phone: string, role: 'customer' | 'pilot') {
  const doc = role === 'customer' ? await Rider.create({ ...DONE_PROFILE, phone }) : await Pilot.create({ phone });
  const userId = String(doc._id);
  const token = app.jwt.sign({ sub: userId, typ: role === 'customer' ? 'access' : 'pilot' });
  return { token, userId };
}

async function adminToken() {
  const r = await app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' } });
  return r.json().data.accessToken as string;
}

async function setCouponsEnabled(on: boolean) {
  const doc = await ConfigSingleton.findOne({ key: 'app_config_customer' });
  await ConfigSingleton.updateOne({ key: 'app_config_customer' }, { $set: { value: { ...(doc!.value as object), couponsEnabled: on } } });
  configCache.clear();
}

async function setup() {
  const city = (await City.findOne())!;
  await FareRule.findOneAndUpdate(
    { cityId: city._id, serviceType: 'bike' },
    {
      cityId: city._id, serviceType: 'bike', version: 1, baseFarePaise: 2000, perKmPaise: 800, perMinutePaise: 100,
      minimumFarePaise: 3000, nightMultiplier: 1, surgeMultiplier: 1, waitingPerMinutePaise: 0,
      cancellationFeePaise: 2000, platformFeePaise: 500,
    },
    { upsert: true },
  );
  const rider = await login('9000000021', 'customer');
  const pilot = await login('9000000022', 'pilot');
  await Pilot.updateOne(
    { _id: pilot.userId },
    { $set: { online: true, idle: true, kycStatus: 'approved', vehicleType: 'bike', vehicleNumber: 'TS09AB1234',
      location: { type: 'Point', coordinates: [79.5941, 17.9689] } } },
  );
  await app.inject({ method: 'POST', url: '/api/v1/pilot/online', headers: { authorization: `Bearer ${pilot.token}` },
    payload: { online: true, lat: 17.9689, lng: 79.5941 } });
  return { city, rider, pilot };
}

const auth = (t: string) => ({ authorization: `Bearer ${t}` });

async function estimate(token: string, cityId: string) {
  const est = await app.inject({
    method: 'POST', url: '/api/v1/rides/estimate', headers: auth(token),
    payload: { serviceType: 'bike', cityId, pickup: PICKUP, drop: DROP },
  });
  expect(est.statusCode, est.body).toBe(200);
  return est.json().data as { quoteId: string; fare: { totalPaise: number } };
}

const book = (token: string, quoteId: string, key: string, couponCode?: string, paymentMethod = 'cash') =>
  app.inject({ method: 'POST', url: '/api/v1/rides', headers: auth(token), payload: { quoteId, idempotencyKey: key, paymentMethod, couponCode } });

const mk = (over: Record<string, unknown> = {}) =>
  Coupon.create({ code: 'SAVE10', title: 'Save', discountType: 'flat', discountValue: 1000, ...over });

describe('coupons kill switch', () => {
  it('rejects available / validate / booking with COUPONS_DISABLED when couponsEnabled=false', async () => {
    const s = await setup();
    await mk();
    const q = await estimate(s.rider.token, String(s.city._id));
    const av = await app.inject({ method: 'GET', url: '/api/v1/coupons/available', headers: auth(s.rider.token) });
    expect(av.statusCode).toBe(403);
    expect(av.json().error.code).toBe('COUPONS_DISABLED');
    const va = await app.inject({
      method: 'POST', url: '/api/v1/coupons/validate', headers: auth(s.rider.token),
      payload: { code: 'SAVE10', serviceType: 'bike', farePaise: q.fare.totalPaise, citySlug: 'warangal' },
    });
    expect(va.json().error.code).toBe('COUPONS_DISABLED');
    const b = await book(s.rider.token, q.quoteId, 'cpn-off-0001', 'SAVE10');
    expect(b.json().error.code).toBe('COUPONS_DISABLED');
    // Nothing was consumed: the quote is still usable without a coupon, and no coupon use was taken.
    expect((await RideQuote.findOne({ quoteId: q.quoteId }))!.usedAt).toBeFalsy();
    expect((await Coupon.findOne({ code: 'SAVE10' }))!.usedCount).toBe(0);
    expect((await book(s.rider.token, q.quoteId, 'cpn-off-0002')).statusCode).toBe(200);
  });

  it('bootstrap returns couponsEnabled', async () => {
    await setCouponsEnabled(true);
    const r = await app.inject({ method: 'GET', url: '/api/v1/app/bootstrap?app=customer&platform=android&build=1' });
    expect(r.json().data.couponsEnabled).toBe(true);
    expect(r.json().data.customerOffers.couponsEnabled).toBe(true);
  });
});

describe('discount maths', () => {
  it('flat and percentage are whole rupees, capped by maxDiscountPaise and the fare', () => {
    expect(computeCouponDiscount({ discountType: 'flat', discountValue: 2000 }, 9000)).toBe(2000);
    expect(computeCouponDiscount({ discountType: 'flat', discountValue: 5000 }, 3000)).toBe(3000);
    // 15% of Rs 77 = 11.55 -> Rs 12
    expect(computeCouponDiscount({ discountType: 'percentage', discountValue: 15 }, 7700)).toBe(1200);
    // 50% of Rs 200 = 100 but capped at Rs 40
    expect(computeCouponDiscount({ discountType: 'percentage', discountValue: 50, maxDiscountPaise: 4000 }, 20000)).toBe(4000);
    for (const f of [3300, 4700, 8100]) expect(computeCouponDiscount({ discountType: 'percentage', discountValue: 12, maxDiscountPaise: 9900 }, f) % 100).toBe(0);
  });

  it('validate enforces min fare, city, service, window, per-user limit and returns final fare', async () => {
    await setCouponsEnabled(true);
    const s = await setup();
    const validate = (code: string, over: Record<string, unknown> = {}) =>
      app.inject({
        method: 'POST', url: '/api/v1/coupons/validate', headers: auth(s.rider.token),
        payload: { code, serviceType: 'bike', farePaise: 8000, citySlug: 'warangal', paymentMethod: 'cash', ...over },
      });
    await mk({ code: 'PCT', discountType: 'percentage', discountValue: 20, maxDiscountPaise: 1000, minFarePaise: 5000 });
    const ok = await validate('pct'); // codes are case-insensitive
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().data).toMatchObject({ discountPaise: 1000, finalFarePaise: 7000, originalFarePaise: 8000 });
    expect((await validate('PCT', { farePaise: 4000 })).json().error.code).toBe('COUPON_MIN_FARE');
    expect((await validate('PCT', { citySlug: 'hyderabad' })).json().data).toMatchObject({ discountPaise: 1000 }); // no city restriction

    await mk({ code: 'AUTOONLY', serviceTypes: ['auto'] });
    expect((await validate('AUTOONLY')).json().error.code).toBe('COUPON_NOT_APPLICABLE');
    await mk({ code: 'HYDONLY', citySlugs: ['hyderabad'] });
    expect((await validate('HYDONLY')).json().error.code).toBe('COUPON_NOT_APPLICABLE');
    await mk({ code: 'UPIONLY', paymentMethods: ['upi'] });
    expect((await validate('UPIONLY')).json().error.code).toBe('COUPON_NOT_APPLICABLE');
    await mk({ code: 'LATER', startsAt: new Date(Date.now() + 3_600_000) });
    expect((await validate('LATER')).json().error.code).toBe('COUPON_NOT_STARTED');
    await mk({ code: 'OLD', expiresAt: new Date(Date.now() - 1000) });
    expect((await validate('OLD')).json().error.code).toBe('COUPON_EXPIRED');
    await mk({ code: 'PAUSED', isActive: false });
    expect((await validate('PAUSED')).json().error.code).toBe('COUPON_INVALID');
    await mk({ code: 'NEWONLY', audience: 'students' });
    expect((await validate('NEWONLY')).json().error.code).toBe('COUPON_AUDIENCE');
    expect((await validate('NOPE')).json().error.code).toBe('COUPON_INVALID');

    // per-user limit: a reserved use counts
    const c = (await Coupon.findOne({ code: 'PCT' }))!;
    await CouponRedemption.create({ couponId: c._id, code: 'PCT', riderId: s.rider.userId, rideId: new (await import('mongoose')).Types.ObjectId(), discountPaise: 1000, status: 'reserved' });
    expect((await validate('PCT')).json().error.code).toBe('COUPON_USER_LIMIT');
  });

  it('available lists only public, live, unused, matching coupons', async () => {
    await setCouponsEnabled(true);
    const s = await setup();
    await mk({ code: 'SHOWN' });
    await mk({ code: 'PRIVATE', isPublic: false });
    await mk({ code: 'FULL', maxTotalUses: 1, usedCount: 1 });
    await mk({ code: 'AUTOONLY', serviceTypes: ['auto'] });
    const r = await app.inject({ method: 'GET', url: '/api/v1/coupons/available?serviceType=bike&citySlug=warangal', headers: auth(s.rider.token) });
    expect(r.json().data.items.map((i: { code: string }) => i.code)).toEqual(['SHOWN']);
  });

  it('available exposes city scope and the rider’s remaining uses', async () => {
    await setCouponsEnabled(true);
    const s = await setup();
    await mk({ code: 'LIMITED', maxUsesPerUser: 3, maxUsesPerUserPerDay: 2, citySlugs: ['warangal'] });
    await mk({ code: 'OPEN', maxUsesPerUser: null, maxUsesPerUserPerDay: null });
    const r = await app.inject({ method: 'GET', url: '/api/v1/coupons/available?citySlug=warangal', headers: auth(s.rider.token) });
    const items = r.json().data.items as Array<Record<string, unknown>>;
    const limited = items.find((i) => i.code === 'LIMITED')!;
    expect(limited.citySlugs).toEqual(['warangal']);
    expect(limited.remainingUserUses).toBe(3);
    expect(limited.remainingTodayUses).toBe(2);
    const open = items.find((i) => i.code === 'OPEN')!;
    expect(open.remainingUserUses).toBeNull();
    expect(open.remainingTodayUses).toBeNull();
  });
});

describe('booking, atomic limit and release', () => {
  it('books with a coupon: snapshot on the ride, usage reserved; no stacking with a discounted quote', async () => {
    await setCouponsEnabled(true);
    const s = await setup();
    await mk();
    const q = await estimate(s.rider.token, String(s.city._id));
    const b = await book(s.rider.token, q.quoteId, 'cpn-book-0001', 'save10');
    expect(b.statusCode, b.body).toBe(200);
    const ride = (await Ride.findById(b.json().data.id))!;
    expect(ride).toMatchObject({ couponCode: 'SAVE10', originalFarePaise: q.fare.totalPaise, discountPaise: 1000, finalFarePaise: q.fare.totalPaise - 1000, fareTotalPaise: q.fare.totalPaise - 1000 });
    expect(ride.fare!.discountPaise).toBe(1000);
    expect((await Coupon.findOne({ code: 'SAVE10' }))!.usedCount).toBe(1);
    expect((await CouponRedemption.findOne({ rideId: ride._id }))!.status).toBe('reserved');

    // a quote that already carries a (student / legacy) discount cannot take a second one
    const s2 = await login('9000000031', 'customer');
    const q2 = await estimate(s2.token, String(s.city._id));
    await RideQuote.updateOne({ quoteId: q2.quoteId }, { $set: { 'fare.discountPaise': 500, couponCode: 'STUDENT1' } });
    const stacked = await book(s2.token, q2.quoteId, 'cpn-book-0002', 'SAVE10');
    expect(stacked.json().error.code).toBe('COUPON_STACKING_NOT_ALLOWED');
  });

  it('maxTotalUses is atomic: two riders race for the last use, exactly one wins', async () => {
    await setCouponsEnabled(true);
    const s = await setup();
    await mk({ maxTotalUses: 1 });
    const r2 = await login('9000000032', 'customer');
    const [qa, qb] = await Promise.all([estimate(s.rider.token, String(s.city._id)), estimate(r2.token, String(s.city._id))]);
    const [a, b] = await Promise.all([
      book(s.rider.token, qa.quoteId, 'cpn-race-0001', 'SAVE10'),
      book(r2.token, qb.quoteId, 'cpn-race-0002', 'SAVE10'),
    ]);
    const codes = [a.statusCode, b.statusCode].sort();
    expect(codes).toEqual([200, 400]);
    const loser = a.statusCode === 400 ? a : b;
    expect(loser.json().error.code).toMatch(/COUPON_(EXHAUSTED)/);
    const c = (await Coupon.findOne({ code: 'SAVE10' }))!;
    expect(c.usedCount).toBe(1);
    expect(await CouponRedemption.countDocuments({ status: 'reserved' })).toBe(1);
    // the loser's quote was handed back, so they can still book without the coupon
    const loserQuote = a.statusCode === 400 ? qa : qb;
    const loserTok = a.statusCode === 400 ? s.rider.token : r2.token;
    expect((await book(loserTok, loserQuote.quoteId, 'cpn-race-0003')).statusCode).toBe(200);
  });

  it('releases the use when the rider cancels before pickup', async () => {
    await setCouponsEnabled(true);
    const s = await setup();
    await mk({ maxTotalUses: 5 });
    const q = await estimate(s.rider.token, String(s.city._id));
    const b = await book(s.rider.token, q.quoteId, 'cpn-cancel-0001', 'SAVE10');
    const rideId = b.json().data.id as string;
    expect((await Coupon.findOne({ code: 'SAVE10' }))!.usedCount).toBe(1);
    const c = await app.inject({ method: 'POST', url: `/api/v1/rides/${rideId}/cancel`, headers: auth(s.rider.token), payload: { reasonCode: 'PLAN_CHANGED' } });
    expect(c.statusCode, c.body).toBe(200);
    expect((await Coupon.findOne({ code: 'SAVE10' }))!.usedCount).toBe(0);
    expect((await CouponRedemption.findOne({ rideId }))!.status).toBe('released');
    // retrying never double-releases
    await app.inject({ method: 'POST', url: `/api/v1/rides/${rideId}/cancel`, headers: auth(s.rider.token), payload: { reasonCode: 'PLAN_CHANGED' } });
    expect((await Coupon.findOne({ code: 'SAVE10' }))!.usedCount).toBe(0);
  });

  it('releases the use when the sweeper ends the search as no_pilot_found', async () => {
    await setCouponsEnabled(true);
    const s = await setup();
    await Pilot.updateMany({}, { $set: { online: false, idle: false } });
    await mk();
    const q = await estimate(s.rider.token, String(s.city._id));
    const b = await book(s.rider.token, q.quoteId, 'cpn-nopilot-0001', 'SAVE10');
    const rideId = b.json().data.id as string;
    await Ride.updateOne({ _id: rideId }, { $set: { status: 'searching', searchExpiresAt: new Date(Date.now() - 120_000) } });
    const out = await sweepStaleRides(undefined, new Date());
    expect(out.noPilot).toBe(1);
    expect((await Ride.findById(rideId))!.status).toBe('no_pilot_found');
    expect((await Coupon.findOne({ code: 'SAVE10' }))!.usedCount).toBe(0);
    expect((await CouponRedemption.findOne({ rideId }))!.status).toBe('released');
  });
});

async function completeRide(s: Awaited<ReturnType<typeof setup>>, rideId: string) {
  const acc = await app.inject({ method: 'POST', url: `/api/v1/pilot/rides/${rideId}/accept`, headers: auth(s.pilot.token), payload: { idempotencyKey: `acc-${rideId}` } });
  expect(acc.json(), JSON.stringify(acc.json())).toMatchObject({ ok: true });
  await app.inject({ method: 'POST', url: `/api/v1/pilot/rides/${rideId}/arrived`, headers: auth(s.pilot.token) });
  const view = await app.inject({ method: 'GET', url: `/api/v1/rides/${rideId}`, headers: auth(s.rider.token) });
  await app.inject({ method: 'POST', url: `/api/v1/pilot/rides/${rideId}/start`, headers: auth(s.pilot.token), payload: { otp: view.json().data.startOtp, idempotencyKey: `st-${rideId}` } });
  const done = await app.inject({ method: 'POST', url: `/api/v1/pilot/rides/${rideId}/complete`, headers: auth(s.pilot.token), payload: { idempotencyKey: `done-${rideId}`, collectedCash: true } });
  expect(done.statusCode, done.body).toBe(200);
}

describe('pilot payout on a discounted ride', () => {
  // Commission rule in tests: 15% of the gross, platform fee Rs 5 (see helpers + setup()).
  const expected = (original: number) => {
    const platform = Math.round((original * 1500) / 10_000) + 500;
    return { platform, net: original - platform };
  };

  it('pays the pilot on the pre-discount fare; cash dues shrink by the discount (Prila absorbs it)', async () => {
    await setCouponsEnabled(true);
    const s = await setup();
    await mk({ discountValue: 1000 });
    const q = await estimate(s.rider.token, String(s.city._id));
    const original = q.fare.totalPaise;
    const b = await book(s.rider.token, q.quoteId, 'cpn-pay-0001', 'SAVE10');
    const rideId = b.json().data.id as string;
    await completeRide(s, rideId);

    const exp = expected(original);
    const ride = (await Ride.findById(rideId))!;
    expect(ride.fareTotalPaise).toBe(original - 1000); // the rider paid less ...
    expect(ride.pilotNetPaise).toBe(exp.net); // ... the pilot earned exactly what an undiscounted ride pays
    const wallet = (await PilotWallet.findOne({ pilotId: s.pilot.userId }))!;
    expect(wallet.lifetimeNetPaise).toBe(exp.net);
    expect(wallet.lifetimeGrossPaise).toBe(original);
    // pilot holds (original - 1000) cash and keeps `net`, so owes platform + discount-adjusted cut
    expect(wallet.duesPaise).toBe(exp.platform - 1000);
    expect(wallet.duesPaise + exp.net).toBe(original - 1000);
    expect(ride.platformRevenuePaise).toBe(exp.platform - 1000); // commission + platform fee, less the discount Prila absorbed
    expect((await CouponRedemption.findOne({ rideId }))!.status).toBe('redeemed');
    expect((await Coupon.findOne({ code: 'SAVE10' }))!.usedCount).toBe(1);
  });

  it('a 100% discount: no dues, Prila credits the pilot their full net to the wallet balance', async () => {
    await setCouponsEnabled(true);
    const s = await setup();
    await mk({ code: 'FREE', discountValue: 100_000 }); // far above any fare -> capped at the fare
    const q = await estimate(s.rider.token, String(s.city._id));
    const original = q.fare.totalPaise;
    const b = await book(s.rider.token, q.quoteId, 'cpn-pay-0002', 'FREE');
    expect(b.statusCode, b.body).toBe(200);
    const rideId = b.json().data.id as string;
    expect((await Ride.findById(rideId))!.fareTotalPaise).toBe(0);
    await completeRide(s, rideId);
    const exp = expected(original);
    const wallet = (await PilotWallet.findOne({ pilotId: s.pilot.userId }))!;
    expect(wallet.duesPaise).toBe(0);
    expect(wallet.balancePaise).toBe(exp.net);
    expect(wallet.lifetimeNetPaise).toBe(exp.net);
  });

  it('a ride without a coupon settles exactly as before', async () => {
    await setCouponsEnabled(true);
    const s = await setup();
    const q = await estimate(s.rider.token, String(s.city._id));
    const b = await book(s.rider.token, q.quoteId, 'cpn-pay-0003');
    const rideId = b.json().data.id as string;
    await completeRide(s, rideId);
    const exp = expected(q.fare.totalPaise);
    const wallet = (await PilotWallet.findOne({ pilotId: s.pilot.userId }))!;
    expect(wallet.duesPaise).toBe(exp.platform);
    expect(wallet.lifetimeNetPaise).toBe(exp.net);
  });
});

describe('admin coupons API', () => {
  it('creates, validates, edits, toggles, lists with stats and shows redemptions; all audited', async () => {
    const t = await adminToken();
    const H = auth(t);
    const bad = await app.inject({ method: 'POST', url: '/api/v1/admin/coupons', headers: H, payload: { code: 'bad code', title: 'x', discountType: 'percentage', discountValue: 10 } });
    expect(bad.statusCode).toBe(400);
    const noCap = await app.inject({ method: 'POST', url: '/api/v1/admin/coupons', headers: H, payload: { code: 'PCT10', title: 'x', discountType: 'percentage', discountValue: 10 } });
    expect(noCap.statusCode).toBe(400);
    const badDates = await app.inject({ method: 'POST', url: '/api/v1/admin/coupons', headers: H, payload: { code: 'PCT10', title: 'x', discountType: 'flat', discountValue: 1000, startsAt: '2030-01-02', expiresAt: '2030-01-01' } });
    expect(badDates.statusCode).toBe(400);

    const created = await app.inject({ method: 'POST', url: '/api/v1/admin/coupons', headers: H, payload: { code: 'welcome50', title: 'Welcome', discountType: 'percentage', discountValue: 50, maxDiscountPaise: 5000 } });
    expect(created.statusCode, created.body).toBe(200);
    const id = created.json().data.id as string;
    expect(created.json().data).toMatchObject({ code: 'WELCOME50', status: 'active', usedCount: 0, maxUsesPerUser: 1, audience: 'all' });
    const dup = await app.inject({ method: 'POST', url: '/api/v1/admin/coupons', headers: H, payload: { code: 'WELCOME50', title: 'x', discountType: 'flat', discountValue: 1000 } });
    expect(dup.statusCode).toBe(409);

    const edited = await app.inject({ method: 'PATCH', url: `/api/v1/admin/coupons/${id}`, headers: H, payload: { title: 'Welcome back', maxTotalUses: 100 } });
    expect(edited.json().data).toMatchObject({ title: 'Welcome back', maxTotalUses: 100 });
    // a PATCH never resets the fields it does not mention
    await Coupon.updateOne({ _id: id }, { $set: { audience: 'students', isPublic: false, maxUsesPerUser: 3 } });
    const again = await app.inject({ method: 'PATCH', url: `/api/v1/admin/coupons/${id}`, headers: H, payload: { title: 'Welcome again' } });
    expect(again.json().data).toMatchObject({ title: 'Welcome again', audience: 'students', isPublic: false, maxUsesPerUser: 3 });
    // switching to percentage without a cap, or setting a limit below current usage, is refused
    const lower = await app.inject({ method: 'PATCH', url: `/api/v1/admin/coupons/${id}`, headers: H, payload: { maxDiscountPaise: null } });
    expect(lower.statusCode).toBe(400);

    const paused = await app.inject({ method: 'PATCH', url: `/api/v1/admin/coupons/${id}/toggle`, headers: H, payload: {} });
    expect(paused.json().data).toMatchObject({ isActive: false, status: 'paused' });
    // switching it back on is only possible through /reactivate
    const resume = await app.inject({ method: 'PATCH', url: `/api/v1/admin/coupons/${id}/toggle`, headers: H, payload: { isActive: true } });
    expect(resume.json().error.code).toBe('COUPON_REACTIVATE_REQUIRED');

    const list = await app.inject({ method: 'GET', url: '/api/v1/admin/coupons', headers: H });
    expect(list.json().data.items).toHaveLength(1);
    expect(list.json().data.stats).toMatchObject({ activeCoupons: 0, totalRedemptions: 0, totalDiscountPaise: 0, expiredOrInactive: 1 });
    const reds = await app.inject({ method: 'GET', url: `/api/v1/admin/coupons/${id}/redemptions`, headers: H });
    expect(reds.json().data).toMatchObject({ total: 0, items: [] });

    const { AdminAuditLog } = await import('../src/modules/app/model.js');
    const actions = (await AdminAuditLog.find({ action: /^coupon\./ })).map((a) => a.action).sort();
    expect(actions).toEqual(['coupon.create', 'coupon.pause', 'coupon.update', 'coupon.update']);
    // riders cannot call admin routes
    const s = await login('9000000041', 'customer');
    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/coupons', headers: auth(s.token) })).statusCode).toBeGreaterThanOrEqual(401);
  });
});


/* ───────────── default recurring coupons, IST rules, reactivation ───────────── */

const evalAt = (code: string, riderId: string, now: Date, over: Record<string, unknown> = {}) =>
  evaluateCoupon({ code, riderId, citySlug: 'warangal', serviceType: 'bike', farePaise: 10000, paymentMethod: 'cash', now, ...over });

const rejects = async (p: Promise<unknown>, code: string) => {
  await expect(p).rejects.toMatchObject({ code });
};

// 2026-12-15 is a Tuesday and 2026-12-16 a Wednesday on the IST calendar.
const TUE_NOON_IST = new Date('2026-12-15T06:30:00Z');
const WED_NOON_IST = new Date('2026-12-16T06:30:00Z');
/** Tuesday 20:00 UTC = Wednesday 01:30 IST: Wednesday in India although the UTC date is still Tuesday. */
const WED_EARLY_IST = new Date('2026-12-15T20:00:00Z');
/** Wednesday 19:00 UTC = Thursday 00:30 IST. */
const THU_EARLY_IST = new Date('2026-12-16T19:00:00Z');

async function enableDefault(code: string) {
  await Coupon.updateOne({ code }, { $set: { isActive: true } });
}

describe('default system coupons', () => {
  it('seeds SHAKTHI50 and STUDENT10 once, both OFF, and never overwrites admin edits or state', async () => {
    await ensureDefaultCoupons();
    await ensureDefaultCoupons();
    const all = await Coupon.find({ isSystemDefault: true }).sort({ code: 1 }).lean();
    expect(all.map((c) => c.code)).toEqual(['SHAKTHI50', 'STUDENT10']);
    expect(all.every((c) => c.isActive === false && c.isPublic === true && c.expiresAt == null)).toBe(true);
    expect(all[0]).toMatchObject({ presetKey: 'shakthi_wednesday', discountType: 'percentage', discountValue: 50, maxDiscountPaise: 5000, daysOfWeek: [3], requiresShakthi: true, maxUsesPerUserPerDay: 2 });
    expect(all[1]).toMatchObject({ presetKey: 'student_daily', discountValue: 10, maxDiscountPaise: 2500, daysOfWeek: [], audience: 'students', maxUsesPerUserPerDay: 4 });

    const H = auth(await adminToken());
    const sh = String(all[0]!._id);
    // limits can be tuned; the rule itself cannot
    const tuned = await app.inject({ method: 'PATCH', url: `/api/v1/admin/coupons/${sh}`, headers: H, payload: { maxDiscountPaise: 7000, minFarePaise: 3000, maxUsesPerUserPerDay: 3 } });
    expect(tuned.statusCode, tuned.body).toBe(200);
    const locked = await app.inject({ method: 'PATCH', url: `/api/v1/admin/coupons/${sh}`, headers: H, payload: { discountValue: 90 } });
    expect(locked.json().error.code).toBe('COUPON_DEFAULT_LOCKED');
    await app.inject({ method: 'POST', url: `/api/v1/admin/coupons/${sh}/reactivate`, headers: H, payload: { confirmText: 'confirm' } });

    await ensureDefaultCoupons(); // "restart"
    expect(await Coupon.countDocuments({ isSystemDefault: true })).toBe(2);
    expect(await Coupon.findOne({ code: 'SHAKTHI50' }).lean()).toMatchObject({ maxDiscountPaise: 7000, minFarePaise: 3000, maxUsesPerUserPerDay: 3, isActive: true });
    // there is no delete route at all: defaults (and every other coupon) are permanent
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/admin/coupons/${sh}`, headers: H })).statusCode).toBe(404);
    expect(await Coupon.exists({ code: 'SHAKTHI50' })).toBeTruthy();
  });

  it('survives an admin coupon already using the code (no crash, custom coupon untouched)', async () => {
    await mk({ code: 'STUDENT10', title: 'Mine', discountValue: 500 });
    await expect(ensureDefaultCoupons()).resolves.toBeUndefined();
    expect(await Coupon.findOne({ code: 'STUDENT10' }).lean()).toMatchObject({ title: 'Mine', isSystemDefault: false });
  });
});

describe('SHAKTHI50: IST Wednesday + Shakthi', () => {
  afterEach(() => vi.useRealTimers());

  it('is accepted on an IST Wednesday and rejected on Tuesday / Thursday, including around midnight IST', async () => {
    await setCouponsEnabled(true);
    await ensureDefaultCoupons();
    await enableDefault('SHAKTHI50');
    const woman = await login('9000000051', 'customer');
    await Rider.updateOne({ _id: woman.userId }, { $set: { gender: 'female' } });

    expect(istWeekday(WED_NOON_IST)).toBe(3);
    const ok = await evalAt('SHAKTHI50', woman.userId, WED_NOON_IST, { shakthiRequested: true });
    expect(ok.discountPaise).toBe(5000); // 50% of 100 = 50, within the 50 cap
    expect((await evalAt('SHAKTHI50', woman.userId, WED_EARLY_IST, { shakthiRequested: true })).discountPaise).toBe(5000);
    // big fare: capped at the Rs 50 maximum
    expect((await evalAt('SHAKTHI50', woman.userId, WED_NOON_IST, { shakthiRequested: true, farePaise: 40000 })).discountPaise).toBe(5000);

    await rejects(evalAt('SHAKTHI50', woman.userId, TUE_NOON_IST, { shakthiRequested: true }), 'COUPON_NOT_TODAY');
    await rejects(evalAt('SHAKTHI50', woman.userId, THU_EARLY_IST, { shakthiRequested: true }), 'COUPON_NOT_TODAY');
  });

  it('needs a Shakthi ride by an eligible woman, and honours the per-day cap', async () => {
    await setCouponsEnabled(true);
    await ensureDefaultCoupons();
    await enableDefault('SHAKTHI50');
    const woman = await login('9000000052', 'customer');
    const man = await login('9000000053', 'customer');
    await Rider.updateOne({ _id: woman.userId }, { $set: { gender: 'female' } });
    await Rider.updateOne({ _id: man.userId }, { $set: { gender: 'male' } });

    await rejects(evalAt('SHAKTHI50', woman.userId, WED_NOON_IST), 'COUPON_SHAKTHI_ONLY'); // plain ride
    await rejects(evalAt('SHAKTHI50', man.userId, WED_NOON_IST, { shakthiRequested: true }), 'COUPON_SHAKTHI_ONLY');
    await Rider.updateOne({ _id: woman.userId }, { $set: { shakthiBlocked: true } });
    await rejects(evalAt('SHAKTHI50', woman.userId, WED_NOON_IST, { shakthiRequested: true }), 'COUPON_SHAKTHI_ONLY');
    await Rider.updateOne({ _id: woman.userId }, { $set: { shakthiBlocked: false } });

    // daily cap is 2 per IST day: two reserved uses today block the third, but not tomorrow
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(WED_NOON_IST);
    const c = (await Coupon.findOne({ code: 'SHAKTHI50' }))!;
    for (let i = 0; i < 2; i++) {
      await CouponRedemption.create({ couponId: c._id, code: 'SHAKTHI50', riderId: woman.userId, rideId: new (await import('mongoose')).Types.ObjectId(), discountPaise: 5000, status: 'redeemed' });
    }
    await rejects(evalAt('SHAKTHI50', woman.userId, WED_NOON_IST, { shakthiRequested: true }), 'COUPON_DAILY_LIMIT');
    await CouponRedemption.updateMany({}, { $set: { status: 'released' } });
    expect((await evalAt('SHAKTHI50', woman.userId, WED_NOON_IST, { shakthiRequested: true })).discountPaise).toBe(5000);
  });
});

describe('STUDENT10: verified students only', () => {
  it('accepts a verified student every day, rejects unverified / expired / non-students', async () => {
    await setCouponsEnabled(true);
    await ensureDefaultCoupons();
    await enableDefault('STUDENT10');
    const student = await login('9000000061', 'customer');
    const plain = await login('9000000062', 'customer');
    const pending = await login('9000000063', 'customer');
    const lapsed = await login('9000000064', 'customer');
    const future = new Date(Date.now() + 90 * 86400_000);
    await Rider.updateOne({ _id: student.userId }, { $set: { studentStatus: 'approved', studentVerifiedUntil: future } });
    await Rider.updateOne({ _id: pending.userId }, { $set: { studentStatus: 'pending', studentVerifiedUntil: future } });
    await Rider.updateOne({ _id: lapsed.userId }, { $set: { studentStatus: 'approved', studentVerifiedUntil: new Date(Date.now() - 86400_000) } });

    for (const d of [TUE_NOON_IST, WED_NOON_IST, THU_EARLY_IST]) {
      expect((await evalAt('STUDENT10', student.userId, d)).discountPaise).toBe(1000); // 10% of Rs 100
    }
    expect((await evalAt('STUDENT10', student.userId, WED_NOON_IST, { farePaise: 90000 })).discountPaise).toBe(2500); // Rs 25 cap
    for (const r of [plain, pending, lapsed]) await rejects(evalAt('STUDENT10', r.userId, WED_NOON_IST), 'COUPON_AUDIENCE');
  });
});

describe('expiry and reactivation', () => {
  const past = () => new Date(Date.now() - 3600_000);
  const future = (days = 7) => new Date(Date.now() + days * 86400_000).toISOString();

  it('an expired coupon is rejected at validate and at booking even though isActive is still true', async () => {
    await setCouponsEnabled(true);
    const s = await setup();
    await mk({ code: 'OLD10', expiresAt: past(), isActive: true });
    const q = await estimate(s.rider.token, String(s.city._id));
    const va = await app.inject({ method: 'POST', url: '/api/v1/coupons/validate', headers: auth(s.rider.token), payload: { code: 'OLD10', serviceType: 'bike', farePaise: q.fare.totalPaise, citySlug: 'warangal' } });
    expect(va.json().error.code).toBe('COUPON_EXPIRED');
    const b = await book(s.rider.token, q.quoteId, 'cpn-exp-0001', 'OLD10');
    expect(b.json().error.code).toBe('COUPON_EXPIRED');
    expect((await RideQuote.findOne({ quoteId: q.quoteId }))!.usedAt).toBeFalsy();
    expect(await Coupon.findOne({ code: 'OLD10' })).toBeTruthy(); // never auto-deleted
    const list = await app.inject({ method: 'GET', url: '/api/v1/admin/coupons', headers: auth(await adminToken()) });
    expect(list.json().data.items[0]).toMatchObject({ code: 'OLD10', status: 'expired' });
    expect(list.json().data.stats.expiredOrInactive).toBe(1);
  });

  it('POST /reactivate: wrong text, no / past end date are refused; CONFIRM + future date works and is audited', async () => {
    const H = auth(await adminToken());
    const c = await mk({ code: 'OLD20', expiresAt: past(), isActive: true });
    const url = `/api/v1/admin/coupons/${c._id}/reactivate`;
    const post = (payload: unknown) => app.inject({ method: 'POST', url, headers: H, payload: payload as object });

    expect((await post({ confirmText: 'yes', expiresAt: future() })).json().error.code).toBe('CONFIRM_REQUIRED');
    expect((await post({ confirmText: 'CONFIRM' })).json().error.code).toBe('COUPON_NEW_EXPIRY_REQUIRED');
    expect((await post({ confirmText: 'CONFIRM', expiresAt: past().toISOString() })).json().error.code).toBe('COUPON_EXPIRY_PAST');
    expect((await Coupon.findOne({ code: 'OLD20' }))!.expiresAt!.getTime()).toBeLessThan(Date.now()); // nothing changed

    const ok = await post({ confirmText: '  confirm ', expiresAt: future(14) });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().data).toMatchObject({ code: 'OLD20', isActive: true, status: 'active' });
    expect(new Date(ok.json().data.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect((await post({ confirmText: 'CONFIRM' })).json().error.code).toBe('COUPON_ALREADY_ACTIVE');

    const { AdminAuditLog } = await import('../src/modules/app/model.js');
    expect(await AdminAuditLog.countDocuments({ action: 'coupon.reactivate' })).toBe(1);
  });

  it('reactivating a paused coupon and an exhausted coupon', async () => {
    const H = auth(await adminToken());
    const paused = await mk({ code: 'PAUSED1', isActive: false });
    const r1 = await app.inject({ method: 'POST', url: `/api/v1/admin/coupons/${paused._id}/reactivate`, headers: H, payload: { confirmText: 'CONFIRM' } });
    expect(r1.json().data).toMatchObject({ isActive: true, status: 'active' });

    const full = await mk({ code: 'FULL1', maxTotalUses: 5, usedCount: 5 });
    const url = `/api/v1/admin/coupons/${full._id}/reactivate`;
    // exhausted (status computed from usedCount): a higher limit is required
    expect((await app.inject({ method: 'POST', url, headers: H, payload: { confirmText: 'CONFIRM' } })).json().error.code).toBe('COUPON_NEW_LIMIT_REQUIRED');
    expect((await app.inject({ method: 'POST', url, headers: H, payload: { confirmText: 'CONFIRM', maxTotalUses: 5 } })).json().error.code).toBe('COUPON_NEW_LIMIT_INVALID');
    const ok = await app.inject({ method: 'POST', url, headers: H, payload: { confirmText: 'CONFIRM', maxTotalUses: 20 } });
    expect(ok.json().data).toMatchObject({ maxTotalUses: 20, status: 'active' });
  });
});

describe('coupons off, caps and payout stay intact', () => {
  it('couponsEnabled=false blocks a default coupon too', async () => {
    await ensureDefaultCoupons();
    await enableDefault('STUDENT10');
    const s = await setup();
    const q = await estimate(s.rider.token, String(s.city._id));
    const b = await book(s.rider.token, q.quoteId, 'cpn-off-1001', 'STUDENT10');
    expect(b.json().error.code).toBe('COUPONS_DISABLED');
    await rejects(evalAt('STUDENT10', s.rider.userId, new Date()), 'COUPONS_DISABLED');
  });
});

describe('GET /coupons/available with rider-owned private coupons', () => {
  it('shows a referral coupon first to its owner only; excludes used/expired owned ones; keeps public ones', async () => {
    await setCouponsEnabled(true);
    const owner = await login('9000000031', 'customer');
    const other = await login('9000000032', 'customer');
    await mk({ code: 'PUBLIC1', title: 'Public' });
    await mk({ code: 'REFOWN01', title: 'Referral Reward - ₹30 Off', discountValue: 3000, isPublic: false,
      ownerRiderId: owner.userId, maxTotalUses: 1, issueKey: 'referral:test:1' });
    await mk({ code: 'REFUSED1', title: 'Used', isPublic: false, ownerRiderId: owner.userId, maxTotalUses: 1,
      usedCount: 1, issueKey: 'referral:test:2' });
    await mk({ code: 'REFEXP01', title: 'Expired', isPublic: false, ownerRiderId: owner.userId, maxTotalUses: 1,
      expiresAt: new Date(Date.now() - 60_000), issueKey: 'referral:test:3' });

    const ownerRes = await app.inject({ method: 'GET', url: '/api/v1/coupons/available', headers: auth(owner.token) });
    expect(ownerRes.statusCode, ownerRes.body).toBe(200);
    const ownerItems = ownerRes.json().data.items as { code: string; isPrivate: boolean }[];
    expect(ownerItems.map((i) => i.code)).toEqual(['REFOWN01', 'PUBLIC1']);
    expect(ownerItems[0]!.isPrivate).toBe(true);
    expect(ownerItems[1]!.isPrivate).toBe(false);

    const otherRes = await app.inject({ method: 'GET', url: '/api/v1/coupons/available', headers: auth(other.token) });
    expect((otherRes.json().data.items as { code: string }[]).map((i) => i.code)).toEqual(['PUBLIC1']);
  });
});
