import { afterEach, describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { DeviceToken, NotificationSendLog } from '../src/modules/push/model.js';
import { NudgeRule } from '../src/modules/nudges/model.js';
import { runNudges } from '../src/modules/nudges/service.js';
import { Ride } from '../src/modules/rides/model.js';
import { pushRideOffer } from '../src/modules/push/devices.js';
import { _setMessagingForTests } from '../src/modules/push/service.js';
import { isQuietHours, notifyEvent, renderEvent, sendNudge } from '../src/modules/push/notificationService.js';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';

setupTestApp();

const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOON_IST = new Date('2026-11-28T06:30:00Z'); // 12:00 IST
const MIDNIGHT_IST = new Date('2026-11-27T18:30:00Z'); // 00:00 IST

let seq = 0;
const phone = () => `8${String(1_000_000_000 + seq++).slice(1)}`;
const auth = (t: string) => ({ authorization: `Bearer ${t}` });

async function adminToken() {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    payload: { email: 'ops@prila.local', password: 'adminpass' },
  });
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

async function riderWithDevice(token: string) {
  const r = await Rider.create({ ...DONE_PROFILE, phone: phone(), name: 'Rider' });
  await DeviceToken.create({ userId: r._id, role: 'customer', token, platform: 'android' });
  return { id: String(r._id), phone: r.phone };
}

const withClock = (d: Date) => vi.useFakeTimers({ now: d, toFake: ['Date'] });
/** A past ride, plus the `lastRideAt` that booking would have written. */
const rideAt = async (riderId: string, when: Date) => {
  await Ride.collection.insertOne({ riderId: new Types.ObjectId(riderId), status: 'completed', createdAt: when });
  await Rider.updateOne({ _id: riderId }, { $max: { lastRideAt: when } });
};

describe('guardrails: quiet hours, caps, cooldowns', () => {
  afterEach(() => {
    vi.useRealTimers();
    _setMessagingForTests(null);
  });

  it('quiet hours are 22:00-08:00 IST, boundaries exact', () => {
    expect(isQuietHours(new Date('2026-11-28T16:29:59Z'))).toBe(false); // 21:59:59 IST
    expect(isQuietHours(new Date('2026-11-28T16:30:00Z'))).toBe(true); // 22:00 IST
    expect(isQuietHours(new Date('2026-11-28T02:29:59Z'))).toBe(true); // 07:59:59 IST
    expect(isQuietHours(new Date('2026-11-28T02:30:00Z'))).toBe(false); // 08:00 IST
  });

  it('nudge: sends once, then the daily cap blocks any other nudge; the send is logged', async () => {
    const sent = fakeFcm();
    const a = await riderWithDevice('nudge-token-a-000001');
    const rule = { code: 'RIDER_COMEBACK', title: 'Miss a ride?', body: 'Book now' };
    expect(await sendNudge('rider', a.id, rule, NOON_IST)).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(await NotificationSendLog.countDocuments({ userId: a.id, type: 'NUDGE', ruleKey: 'RIDER_COMEBACK' })).toBe(1);
    // a different rule is still held back by the 1 / 24 h cap
    expect(await sendNudge('rider', a.id, { ...rule, code: 'OTHER' }, NOON_IST)).toBe('blocked');
    expect(sent).toHaveLength(1);
  });

  it('nudge: blocked in quiet hours, honours promo opt-out, uses the offers channel', async () => {
    const sent = fakeFcm();
    const a = await riderWithDevice('nudge-token-b-000002');
    const rule = { code: 'RIDER_COMEBACK', title: 't', body: 'b' };
    expect(await sendNudge('rider', a.id, rule, MIDNIGHT_IST)).toBe('quiet_hours');
    await DeviceToken.updateOne({ userId: a.id }, { promoOptIn: false });
    expect(await sendNudge('rider', a.id, rule, NOON_IST)).toBe('no_device');
    expect(sent).toHaveLength(0);
    await DeviceToken.updateOne({ userId: a.id }, { promoOptIn: true });
    await NotificationSendLog.deleteMany({});
    expect(await sendNudge('rider', a.id, rule, NOON_IST)).toBe('sent');
    const android = sent[0]!.message.android as { notification: { channelId: string } };
    expect(android.notification.channelId).toBe('prila_offers_v1');
  });

  it('per-rule cooldowns: RIDER_COMEBACK 14 days, IDLE_PILOT 24 hours', async () => {
    fakeFcm();
    const a = await riderWithDevice('nudge-token-c-000003');
    const comeback = { code: 'RIDER_COMEBACK', title: 't', body: 'b' };
    const logAt = (userId: string, role: 'rider' | 'pilot', ruleKey: string, ago: number) =>
      NotificationSendLog.create({ userId, role, type: 'NUDGE', ruleKey, sentAt: new Date(NOON_IST.getTime() - ago) });

    await logAt(a.id, 'rider', 'RIDER_COMEBACK', 2 * DAY);
    expect(await sendNudge('rider', a.id, comeback, NOON_IST)).toBe('blocked'); // 2 d < 14 d
    await NotificationSendLog.deleteMany({});
    await logAt(a.id, 'rider', 'RIDER_COMEBACK', 15 * DAY);
    expect(await sendNudge('rider', a.id, comeback, NOON_IST)).toBe('sent'); // 15 d > 14 d

    const p = await Pilot.create({ phone: phone(), status: 'active' });
    await DeviceToken.create({ userId: p._id, role: 'pilot', token: 'nudge-token-pilot-0004', platform: 'android' });
    const idle = { code: 'IDLE_PILOT', title: 't', body: 'b' };
    await logAt(String(p._id), 'pilot', 'IDLE_PILOT', 23 * HOUR);
    expect(await sendNudge('pilot', String(p._id), idle, NOON_IST)).toBe('blocked'); // 23 h
    await NotificationSendLog.deleteMany({});
    await logAt(String(p._id), 'pilot', 'IDLE_PILOT', 25 * HOUR);
    expect(await sendNudge('pilot', String(p._id), idle, NOON_IST)).toBe('sent'); // 25 h
  });

  it('bulk broadcast: blocked at night, 1 per user per 24 h by day, single_phone exempt', async () => {
    const sent = fakeFcm();
    const a = await riderWithDevice('bcast-token-a-000005');
    const admin = await adminToken();
    const bulk = { audience: 'all_customers', title: 'Offer', body: 'Hi', deepLinkRoute: 'home', saveToInbox: false };
    const post = (payload: object) =>
      app.inject({ method: 'POST', url: '/api/v1/admin/notifications/broadcast', headers: auth(admin), payload });

    withClock(MIDNIGHT_IST);
    const night = await post(bulk);
    expect(night.statusCode).toBe(409);
    expect(night.json().error.code).toBe('QUIET_HOURS');
    expect(sent).toHaveLength(0);
    expect((await post({ ...bulk, audience: 'single_phone', targetPhone: a.phone })).statusCode).toBe(200);
    expect(sent).toHaveLength(1); // exempt: a deliberate 1:1 message still goes out at night
    expect(await NotificationSendLog.countDocuments()).toBe(0); // ...and does not use up the cap

    vi.useRealTimers();
    withClock(NOON_IST);
    const first = await post(bulk);
    expect(first.json().data).toMatchObject({ totalTargeted: 1, successCount: 1 });
    expect(await NotificationSendLog.countDocuments({ userId: a.id, type: 'BROADCAST' })).toBe(1);
    const second = await post(bulk);
    expect(second.json().data).toMatchObject({ totalTargeted: 0, cappedUsers: 1 });
  });

  it('transactional pushes ignore quiet hours and the cap', async () => {
    const sent = fakeFcm();
    const a = await riderWithDevice('txn-token-a-000006');
    await NotificationSendLog.create({ userId: a.id, role: 'rider', type: 'BROADCAST' }); // capped right now
    withClock(MIDNIGHT_IST);
    const r = await notifyEvent('RIDE_ARRIVED', a.id, { rideId: 'r1', otp: '1234' });
    expect(r).toMatchObject({ success: 1 });
    expect(sent).toHaveLength(1);
    expect(await NotificationSendLog.countDocuments({ userId: a.id })).toBe(1); // nothing new logged
  });

  it('cron: RIDER_COMEBACK uses the LAST ride date (>7 d, >=1 ride), once, never at night', async () => {
    const sent = fakeFcm();
    const lapsed = await riderWithDevice('cron-token-lapsed-0007');
    const recent = await riderWithDevice('cron-token-recent-0008');
    await riderWithDevice('cron-token-never-00009'); // no rides at all: not a win-back target
    const mixed = await riderWithDevice('cron-token-mixed-00010'); // old ride AND a recent one: not lapsed
    await rideAt(lapsed.id, new Date(NOON_IST.getTime() - 10 * DAY));
    await rideAt(recent.id, new Date(NOON_IST.getTime() - 1 * DAY));
    await rideAt(mixed.id, new Date(NOON_IST.getTime() - 30 * DAY));
    await rideAt(mixed.id, new Date(NOON_IST.getTime() - 2 * DAY));
    // a profile write must NOT make a lapsed rider look active (the old logic keyed off Rider.updatedAt)
    await Rider.updateOne({ _id: lapsed.id }, { $set: { name: 'Touched' } });
    await NudgeRule.create({
      code: 'RIDER_COMEBACK', title: 'Miss a ride?', body: 'Book now', audience: 'rider',
      trigger: 'rider_inactive_days', threshold: 7, enabled: true,
    });

    withClock(MIDNIGHT_IST);
    await runNudges(app.log);
    expect(sent).toHaveLength(0);

    vi.useRealTimers();
    withClock(NOON_IST);
    await runNudges(app.log);
    expect(sent.flatMap((s) => s.tokens)).toEqual(['cron-token-lapsed-0007']);
    await runNudges(app.log); // next tick: inside the 14-day cooldown
    expect(sent).toHaveLength(1);
  });

  it('disabled rules (as seeded) never send', async () => {
    const sent = fakeFcm();
    const lapsed = await riderWithDevice('cron-token-off-000011');
    await rideAt(lapsed.id, new Date(NOON_IST.getTime() - 10 * DAY));
    await NudgeRule.create({ code: 'RIDER_COMEBACK', title: 't', body: 'b', trigger: 'rider_inactive_days', threshold: 7, enabled: false });
    withClock(NOON_IST);
    await runNudges(app.log);
    expect(sent).toHaveLength(0);
  });
});

describe('legacy push paths now use sendToTokens', () => {
  afterEach(() => _setMessagingForTests(null));

  it('pushRideOffer: pilot chime channel, 30 s TTL, dead tokens cleaned', async () => {
    const p = await Pilot.create({ phone: phone(), status: 'active' });
    await DeviceToken.create({ userId: p._id, role: 'pilot', token: 'offer-dead-token-0012', platform: 'android' });
    const msgs: Array<Record<string, unknown>> = [];
    _setMessagingForTests({
      send: async () => 'id',
      sendEachForMulticast: async (msg) => {
        msgs.push(msg as Record<string, unknown>);
        return {
          successCount: 0,
          failureCount: 1,
          responses: [{ success: false, error: { code: 'messaging/registration-token-not-registered' } }],
        };
      },
    });
    pushRideOffer([String(p._id)], 'ride-1');
    await vi.waitFor(async () => expect(await DeviceToken.countDocuments({ token: 'offer-dead-token-0012' })).toBe(0));
    const android = msgs[0]!.android as { ttl: number; notification: { channelId: string; sound: string } };
    expect(android.ttl).toBe(30_000);
    expect(android.notification).toMatchObject({ channelId: 'ride_requests_v2', sound: 'ride_request' });
    expect((msgs[0]!.data as Record<string, string>).type).toBe('ride_offer');
  });

  it('RIDE_CANCELLED_BY_PILOT renders a custom note, else the default copy', () => {
    expect(renderEvent('RIDE_CANCELLED_BY_PILOT').body).toBe('Your Captain cancelled the ride.');
    expect(renderEvent('RIDE_CANCELLED_BY_PILOT', { note: 'Fare not collected.' }).body).toBe('Fare not collected.');
  });
});
