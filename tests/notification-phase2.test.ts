import { afterEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import { City, FareRule } from '../src/modules/app/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { NudgeRule, RideSearchSession } from '../src/modules/nudges/model.js';
import { fillDropName, runNudges } from '../src/modules/nudges/service.js';
import { applyAreaFilter, haversineKm } from '../src/modules/push/area.js';
import { DeviceToken, NotificationCampaign, NotificationSendLog } from '../src/modules/push/model.js';
import { audiencePreview, dispatchDueCampaigns } from '../src/modules/push/notificationService.js';
import { _setMessagingForTests } from '../src/modules/push/service.js';
import { Ride } from '../src/modules/rides/model.js';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';

setupTestApp();

const MIN = 60_000;
const HOUR = 3_600_000;
const NOON_IST = new Date('2026-11-28T06:30:00Z'); // 12:00 IST
const MIDNIGHT_IST = new Date('2026-11-27T18:30:00Z'); // 00:00 IST
const ago = (ms: number, from = NOON_IST) => new Date(from.getTime() - ms);

let seq = 0;
const phone = () => `7${String(1_000_000_000 + seq++).slice(1)}`;
const auth = (t: string) => ({ authorization: `Bearer ${t}` });
const withClock = (d: Date) => vi.useFakeTimers({ now: d, toFake: ['Date'] });

async function adminToken() {
  const res = await app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' } });
  return res.json().data.accessToken as string;
}

type Sent = { tokens: string[]; message: Record<string, unknown> };
function fakeFcm() {
  const sent: Sent[] = [];
  _setMessagingForTests({
    send: async () => 'id',
    sendEachForMulticast: async (msg) => {
      const m = msg as { tokens: string[] } & Record<string, unknown>;
      sent.push({ tokens: m.tokens, message: m });
      return { successCount: m.tokens.length, failureCount: 0, responses: m.tokens.map(() => ({ success: true })) };
    },
  });
  return sent;
}
const titleOf = (s: Sent) => (s.message.notification as { title: string }).title;

async function riderWithDevice(token: string, extra: Record<string, unknown> = {}) {
  const r = await Rider.create({ ...DONE_PROFILE, phone: phone(), name: 'Rider', ...extra });
  await DeviceToken.create({ userId: r._id, role: 'customer', token, platform: 'android' });
  return { id: String(r._id), phone: r.phone };
}
const session = (riderId: string, lat: number, lng: number, checkedAt: Date, extra: Record<string, unknown> = {}) =>
  RideSearchSession.create({ riderId, serviceType: 'bike', pickup: { type: 'Point', coordinates: [lng, lat] }, checkedAt, nudgedAt: null, ...extra });
/** A past ride, plus the `lastRideAt` that booking would have written. */
const rideAt = async (riderId: string, when: Date, lat = 17.97, lng = 79.59) => {
  await Ride.collection.insertOne({
    riderId: new Types.ObjectId(riderId),
    status: 'completed',
    createdAt: when,
    pickup: { location: { type: 'Point', coordinates: [lng, lat] } },
  });
  await Rider.updateOne({ _id: riderId }, { $max: { lastRideAt: when } });
};
const campaign = (over: Record<string, unknown> = {}) =>
  NotificationCampaign.create({
    adminId: 'admin',
    audience: 'all_customers',
    title: 'Hello',
    body: 'Captains are nearby',
    deepLinkRoute: 'home',
    saveToInbox: false,
    status: 'scheduled',
    scheduledAt: ago(MIN),
    ...over,
  });

// Hanamkonda-ish centre; "far" is Hyderabad (~130 km away).
const CENTER = { lat: 18.0, lng: 79.58 };
const NEAR = { lat: 18.01, lng: 79.59 };
const FAR = { lat: 17.385, lng: 78.4867 };

afterEach(() => {
  vi.useRealTimers();
  _setMessagingForTests(null);
});

describe('area targeting', () => {
  it('haversine sanity: ~1.5 km near, >100 km far', () => {
    expect(haversineKm(CENTER.lat, CENTER.lng, NEAR.lat, NEAR.lng)).toBeLessThan(2);
    expect(haversineKm(CENTER.lat, CENTER.lng, FAR.lat, FAR.lng)).toBeGreaterThan(100);
  });

  it('city: only riders / pilots of that city', async () => {
    const city = (await City.findOne())!;
    const a = await riderWithDevice('area-city-a-0000001', { cityId: city._id });
    await riderWithDevice('area-city-b-0000002'); // no city
    const p = await Pilot.create({ phone: phone(), status: 'active', cityId: city._id });
    const q = await Pilot.create({ phone: phone(), status: 'active' });
    const area = { cityId: String(city._id) };
    const all = (await Rider.find().distinct('_id')).map(String);
    expect(await applyAreaFilter('rider', all, area)).toEqual([a.id]);
    expect(await applyAreaFilter('pilot', [String(p._id), String(q._id)], area)).toEqual([String(p._id)]);
  });

  it('radius: riders by their NEWEST known location (ride pickup vs. last search), pilots by position', async () => {
    const nearBySearch = await riderWithDevice('area-rad-a-0000003');
    const movedAway = await riderWithDevice('area-rad-b-0000004'); // old ride near, newer search far
    const movedBack = await riderWithDevice('area-rad-c-0000005'); // old ride far, newer search near
    const unlocatable = await riderWithDevice('area-rad-d-0000006'); // never rode, never searched
    await session(nearBySearch.id, NEAR.lat, NEAR.lng, ago(HOUR));
    await rideAt(movedAway.id, ago(48 * HOUR), NEAR.lat, NEAR.lng);
    await session(movedAway.id, FAR.lat, FAR.lng, ago(HOUR));
    await rideAt(movedBack.id, ago(48 * HOUR), FAR.lat, FAR.lng);
    await session(movedBack.id, NEAR.lat, NEAR.lng, ago(HOUR));
    const area = { centerLat: CENTER.lat, centerLng: CENTER.lng, radiusKm: 10 };
    const all = [nearBySearch, movedAway, movedBack, unlocatable].map((r) => r.id);
    expect((await applyAreaFilter('rider', all, area)).sort()).toEqual([nearBySearch.id, movedBack.id].sort());

    const near = await Pilot.create({ phone: phone(), status: 'active', location: { type: 'Point', coordinates: [NEAR.lng, NEAR.lat] } });
    const far = await Pilot.create({ phone: phone(), status: 'active', location: { type: 'Point', coordinates: [FAR.lng, FAR.lat] } });
    expect(await applyAreaFilter('pilot', [String(near._id), String(far._id)], area)).toEqual([String(near._id)]);
  });

  it('audience-count shows the exact filtered number; validation rejects bad areas', async () => {
    fakeFcm();
    const a = await riderWithDevice('area-cnt-a-0000007');
    const b = await riderWithDevice('area-cnt-b-0000008');
    await session(a.id, NEAR.lat, NEAR.lng, ago(HOUR));
    await session(b.id, FAR.lat, FAR.lng, ago(HOUR));
    const admin = await adminToken();
    const count = (areaFilter?: object, audience = 'all_customers') =>
      app.inject({ method: 'POST', url: '/api/v1/admin/notifications/audience-count', headers: auth(admin), payload: { audience, areaFilter } });

    const everyone = await count();
    expect(everyone.json().data).toMatchObject({ users: 2, devices: 2 });
    const near = await count({ centerLat: CENTER.lat, centerLng: CENTER.lng, radiusKm: 10 });
    expect(near.json().data).toMatchObject({ users: 1, devices: 1, matchedUsers: 1 });
    expect((await count({ cityId: '5f0000000000000000000001', radiusKm: 5, centerLat: 1, centerLng: 1 })).statusCode).toBe(400); // both
    expect((await count({ centerLat: 18 })).statusCode).toBe(400); // radius needs all three
    expect((await count({ cityId: 'nope' })).statusCode).toBe(400);
    expect((await count({ cityId: '5f0000000000000000000001' }, 'single_phone')).statusCode).toBe(400);

    const dry = await audiencePreview('all_customers', undefined, { centerLat: FAR.lat, centerLng: FAR.lng, radiusKm: 5 });
    expect(dry.users).toBe(1);
  });
});

describe('scheduled broadcasts', () => {
  const post = (admin: string, payload: object) =>
    app.inject({ method: 'POST', url: '/api/v1/admin/notifications/broadcast', headers: auth(admin), payload });
  const base = { audience: 'all_customers', title: 'Hi', body: 'Body', deepLinkRoute: 'home', saveToInbox: false };

  it('POST with scheduledAt only saves it (no push); too-soon times are rejected; history shows status', async () => {
    const sent = fakeFcm();
    await riderWithDevice('sched-a-00000000009');
    const admin = await adminToken();
    expect((await post(admin, { ...base, scheduledAt: new Date(Date.now() + 10_000).toISOString() })).statusCode).toBe(400);
    expect((await post(admin, { ...base, scheduledAt: 'tomorrow' })).statusCode).toBe(400);

    const at = new Date(Date.now() + 3 * HOUR).toISOString();
    const res = await post(admin, { ...base, scheduledAt: at, areaFilter: { centerLat: 18, centerLng: 79.58, radiusKm: 5 } });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ status: 'scheduled', scheduledAt: at });
    expect(sent).toHaveLength(0);
    const list = await app.inject({ method: 'GET', url: '/api/v1/admin/notifications/campaigns', headers: auth(admin) });
    expect(list.json().data.items[0]).toMatchObject({ status: 'scheduled', scheduledAt: at, areaFilter: { radiusKm: 5, centerLat: 18 } });
  });

  it('dispatches due campaigns once: sent + counts, not re-sent on the next tick', async () => {
    const sent = fakeFcm();
    const r = await riderWithDevice('sched-b-00000000010');
    const c = await campaign();
    await campaign({ scheduledAt: new Date(NOON_IST.getTime() + HOUR) }); // not due yet
    const first = await dispatchDueCampaigns(NOON_IST);
    expect(first).toMatchObject({ due: 1, dispatched: 1, held: 0 });
    expect(sent.flatMap((s) => s.tokens)).toEqual(['sched-b-00000000010']);
    const row = await NotificationCampaign.findById(c._id).lean();
    expect(row).toMatchObject({ status: 'sent', totalTargeted: 1, successCount: 1, failureCount: 0 });
    expect(row?.sentAt).toBeTruthy();
    expect(await NotificationSendLog.countDocuments({ userId: r.id, type: 'BROADCAST' })).toBe(1);
    expect(await dispatchDueCampaigns(NOON_IST)).toMatchObject({ due: 0, dispatched: 0 });
    expect(sent).toHaveLength(1);
  });

  it('two overlapping dispatchers never send the same campaign twice (atomic claim)', async () => {
    const sent = fakeFcm();
    await riderWithDevice('sched-c-00000000011');
    await campaign();
    const [a, b] = await Promise.all([dispatchDueCampaigns(NOON_IST), dispatchDueCampaigns(NOON_IST)]);
    expect(a.dispatched + b.dispatched).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it('area is applied at send time', async () => {
    const sent = fakeFcm();
    const near = await riderWithDevice('sched-d-00000000012');
    const far = await riderWithDevice('sched-e-00000000013');
    await session(near.id, NEAR.lat, NEAR.lng, ago(HOUR));
    await session(far.id, FAR.lat, FAR.lng, ago(HOUR));
    await campaign({ areaFilter: { centerLat: CENTER.lat, centerLng: CENTER.lng, radiusKm: 10 } });
    await dispatchDueCampaigns(NOON_IST);
    expect(sent.flatMap((s) => s.tokens)).toEqual(['sched-d-00000000012']);
  });

  it('bulk campaigns are HELD during quiet hours and go out after 08:00 IST; single_phone is not held', async () => {
    const sent = fakeFcm();
    await riderWithDevice('sched-f-00000000014');
    const held = await campaign({ scheduledAt: ago(HOUR, MIDNIGHT_IST) });
    const night = await dispatchDueCampaigns(MIDNIGHT_IST);
    expect(night).toMatchObject({ due: 1, dispatched: 0, held: 1 });
    expect((await NotificationCampaign.findById(held._id).lean())?.status).toBe('scheduled');
    expect(sent).toHaveLength(0);

    const morning = await dispatchDueCampaigns(new Date('2026-11-28T03:00:00Z')); // 08:30 IST
    expect(morning.dispatched).toBe(1);
    expect((await NotificationCampaign.findById(held._id).lean())?.status).toBe('sent');

    const one = await riderWithDevice('sched-g-00000000015');
    await campaign({ audience: 'single_phone', targetPhone: one.phone, scheduledAt: ago(HOUR, MIDNIGHT_IST) });
    expect((await dispatchDueCampaigns(MIDNIGHT_IST)).dispatched).toBe(1);
  });

  it('cancel: scheduled -> cancelled and never sent; second cancel is 409; unknown id is 404', async () => {
    const sent = fakeFcm();
    await riderWithDevice('sched-h-00000000016');
    const admin = await adminToken();
    const c = await campaign();
    const cancel = (id: string, token = admin) =>
      app.inject({ method: 'PATCH', url: `/api/v1/admin/notifications/campaigns/${id}/cancel`, headers: auth(token) });
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/admin/notifications/campaigns/${c._id}/cancel` })).statusCode).toBe(401);
    const ok = await cancel(String(c._id));
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data).toMatchObject({ status: 'cancelled' });
    expect(await dispatchDueCampaigns(NOON_IST)).toMatchObject({ due: 0, dispatched: 0 });
    expect(sent).toHaveLength(0);
    const again = await cancel(String(c._id));
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('CAMPAIGN_NOT_CANCELLABLE');
    const sentOne = await campaign({ status: 'sent' });
    expect((await cancel(String(sentOne._id))).statusCode).toBe(409);
    expect((await cancel('5f0000000000000000000009')).statusCode).toBe(404);
    expect((await cancel('not-an-id')).statusCode).toBe(400);
  });
});

describe('automatic ride nudges', () => {
  const rule = (code: string, trigger: string, title: string, body: string) =>
    NudgeRule.create({ code, trigger: trigger as never, title, body, audience: 'rider', enabled: true, threshold: 1 });
  const setCreatedAt = (id: string, d: Date) => Rider.collection.updateOne({ _id: new Types.ObjectId(id) }, { $set: { createdAt: d } });

  it('copy: {dropName} fills in, and drops out cleanly when there is no name', () => {
    expect(fillDropName('Still heading to {dropName}?', 'Kazipet')).toBe('Still heading to Kazipet?');
    expect(fillDropName('Still heading to {dropName}?', '  ')).toBe('Still heading out?');
    expect(fillDropName('Still heading to {dropName}?', null)).toBe('Still heading out?');
  });

  it('WELCOME_24H_NO_RIDE: 24-48 h old, zero rides, once ever, ride-only copy', async () => {
    const sent = fakeFcm();
    const eligible = await riderWithDevice('wel-a-0000000000017');
    const tooNew = await riderWithDevice('wel-b-0000000000018');
    const tooOld = await riderWithDevice('wel-c-0000000000019');
    const rode = await riderWithDevice('wel-d-0000000000020');
    const suspended = await riderWithDevice('wel-e-0000000000021', { status: 'suspended' });
    await setCreatedAt(eligible.id, ago(30 * HOUR));
    await setCreatedAt(tooNew.id, ago(10 * HOUR));
    await setCreatedAt(tooOld.id, ago(60 * HOUR));
    await setCreatedAt(rode.id, ago(30 * HOUR));
    await setCreatedAt(suspended.id, ago(30 * HOUR));
    await rideAt(rode.id, ago(2 * HOUR));
    await rule('WELCOME_24H_NO_RIDE', 'rider_no_ride_24h', 'Your first Prila ride is waiting', 'Book a quick Bike or Auto ride in minutes.');

    withClock(MIDNIGHT_IST);
    await runNudges(app.log);
    expect(sent).toHaveLength(0); // quiet hours

    vi.useRealTimers();
    withClock(NOON_IST);
    await runNudges(app.log);
    expect(sent.flatMap((s) => s.tokens)).toEqual(['wel-a-0000000000017']);
    expect(titleOf(sent[0]!)).toBe('Your first Prila ride is waiting');
    await runNudges(app.log); // next tick: still inside the 24 h window, but already welcomed
    expect(sent).toHaveLength(1);
  });

  it('ABANDONED_SEARCH_CHECK: 20-60 min old, unclaimed, not booked afterwards; claimed before sending', async () => {
    const sent = fakeFcm();
    const ok = await riderWithDevice('aban-a-000000000022');
    const noName = await riderWithDevice('aban-b-000000000023');
    const fresh = await riderWithDevice('aban-c-000000000024');
    const stale = await riderWithDevice('aban-d-000000000025');
    const booked = await riderWithDevice('aban-e-000000000026');
    const done = await riderWithDevice('aban-f-000000000027');
    const capped = await riderWithDevice('aban-g-000000000028');
    await session(ok.id, 18, 79.5, ago(30 * MIN), { dropName: 'Kazipet Bus Stand' });
    await session(noName.id, 18, 79.5, ago(25 * MIN));
    await session(fresh.id, 18, 79.5, ago(10 * MIN), { dropName: 'A' });
    await session(stale.id, 18, 79.5, ago(90 * MIN), { dropName: 'B' });
    await session(booked.id, 18, 79.5, ago(30 * MIN), { dropName: 'C' });
    await rideAt(booked.id, ago(20 * MIN)); // booked AFTER searching
    await session(done.id, 18, 79.5, ago(30 * MIN), { dropName: 'D', nudgedAt: ago(5 * MIN) });
    await session(capped.id, 18, 79.5, ago(30 * MIN), { dropName: 'E' });
    await NotificationSendLog.create({ userId: capped.id, role: 'rider', type: 'BROADCAST', sentAt: ago(HOUR) }); // daily cap used up
    await rule('ABANDONED_SEARCH_CHECK', 'abandoned_search', 'Still heading to {dropName}?', "Prila Captains are available nearby whenever you're ready.");

    withClock(NOON_IST);
    await runNudges(app.log);
    const byToken = new Map(sent.map((s) => [s.tokens[0]!, titleOf(s)]));
    expect([...byToken.keys()].sort()).toEqual(['aban-a-000000000022', 'aban-b-000000000023']);
    expect(byToken.get('aban-a-000000000022')).toBe('Still heading to Kazipet Bus Stand?');
    expect(byToken.get('aban-b-000000000023')).toBe('Still heading out?');
    // claimed even when the cap blocked the push: marked before sending, per spec; booked / fresh / stale untouched
    const claimed = async (id: string) => (await RideSearchSession.findOne({ riderId: id }).lean())?.nudgedAt != null;
    expect(await claimed(ok.id)).toBe(true);
    expect(await claimed(capped.id)).toBe(true);
    expect(await claimed(fresh.id)).toBe(false);
    expect(await claimed(stale.id)).toBe(false);
    expect(await claimed(booked.id)).toBe(false);
    await runNudges(app.log);
    expect(sent).toHaveLength(2); // no second nudge for anyone
  });

  it('a successful estimate records / refreshes the search session', async () => {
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
    const otp = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/request', payload: { phone: '9000000031', app: 'customer' } });
    const verify = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/verify',
      payload: { phone: '9000000031', app: 'customer', code: otp.json().data.debugCode },
    });
    const token = verify.json().data.accessToken as string;
    const riderId = verify.json().data.userId as string;
    const estimate = (dropName: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/rides/estimate',
        headers: auth(token),
        payload: {
          serviceType: 'bike',
          cityId: String(city._id),
          pickup: { lat: 17.9689, lng: 79.5941, name: 'Habsiguda' },
          drop: { lat: 17.99, lng: 79.61, name: dropName },
        },
      });
    expect((await estimate('Hanamkonda')).statusCode).toBe(200);
    await vi.waitFor(async () => expect(await RideSearchSession.countDocuments({ riderId })).toBe(1));
    expect(await RideSearchSession.findOne({ riderId }).lean()).toMatchObject({
      serviceType: 'bike',
      dropName: 'Hanamkonda',
      nudgedAt: null,
      pickup: { coordinates: [79.5941, 17.9689] },
    });
    await RideSearchSession.updateOne({ riderId }, { $set: { nudgedAt: new Date() } });
    expect((await estimate('Kazipet')).statusCode).toBe(200);
    await vi.waitFor(async () => expect((await RideSearchSession.findOne({ riderId }).lean())?.dropName).toBe('Kazipet'));
    expect((await RideSearchSession.findOne({ riderId }).lean())?.nudgedAt).toBeNull(); // a new search re-arms it
    expect(await RideSearchSession.countDocuments({ riderId })).toBe(1); // one row per rider
  });

  it('RIDER_COMEBACK uses the new ride-only copy and the 14-day cooldown (seeded rule shape)', async () => {
    const sent = fakeFcm();
    const lapsed = await riderWithDevice('comeback-a-0000000029');
    await rideAt(lapsed.id, ago(10 * 24 * HOUR));
    await rule('RIDER_COMEBACK', 'rider_inactive_days', 'Need a ride today?', "Prila Captains are nearby whenever you're ready to head out.");
    await NudgeRule.updateOne({ code: 'RIDER_COMEBACK' }, { $set: { threshold: 7 } });
    withClock(NOON_IST);
    await runNudges(app.log);
    expect(sent).toHaveLength(1);
    expect(titleOf(sent[0]!)).toBe('Need a ride today?');
    await NotificationSendLog.updateMany({}, { $set: { sentAt: ago(13 * 24 * HOUR) } });
    await runNudges(app.log);
    expect(sent).toHaveLength(1); // 13 d < 14 d
    await NotificationSendLog.updateMany({}, { $set: { sentAt: ago(15 * 24 * HOUR) } });
    await runNudges(app.log);
    expect(sent).toHaveLength(2); // 15 d > 14 d
  });
});
