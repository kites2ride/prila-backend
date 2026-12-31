import { afterEach, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';
import { Rider } from '../src/modules/auth/model.js';
import { backfillRiderLastRideAt } from '../src/modules/nudges/backfill.js';
import { ensureDefaultNudgeRules } from '../src/modules/nudges/defaults.js';
import { NudgeRule, RideSearchSession } from '../src/modules/nudges/model.js';
import { runNudges } from '../src/modules/nudges/service.js';
import { DeviceToken, NotificationSendLog } from '../src/modules/push/model.js';
import { _setMessagingForTests } from '../src/modules/push/service.js';
import { Ride } from '../src/modules/rides/model.js';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';

setupTestApp();

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const at = (iso: string) => new Date(`${iso}+05:30`); // IST wall clock
const NOON = at('2026-11-28T12:00:00');
const withClock = (d: Date) => vi.useFakeTimers({ now: d, toFake: ['Date'] });

let seq = 0;
const phone = () => `6${String(1_000_000_000 + seq++).slice(1)}`;

function fakeFcm() {
  const tokens: string[] = [];
  _setMessagingForTests({
    send: async () => 'id',
    sendEachForMulticast: async (msg) => {
      const t = (msg as { tokens: string[] }).tokens;
      tokens.push(...t);
      return { successCount: t.length, failureCount: 0, responses: t.map(() => ({ success: true })) };
    },
  });
  return tokens;
}

async function rider(token: string, extra: Record<string, unknown> = {}) {
  const r = await Rider.create({ ...DONE_PROFILE, phone: phone(), name: 'Rider', ...extra });
  await DeviceToken.create({ userId: r._id, role: 'customer', token, platform: 'android' });
  return String(r._id);
}
const ride = (riderId: string, createdAt: Date) =>
  Ride.collection.insertOne({ riderId: new Types.ObjectId(riderId), status: 'completed', createdAt });
const enableAllButPilot = async () => {
  await ensureDefaultNudgeRules();
  await NudgeRule.updateMany({ code: { $ne: 'IDLE_PILOT' } }, { $set: { enabled: true } });
};
const lastRun = async (code: string) => (await NudgeRule.findOne({ code }).lean())?.lastRunAt;

/** One rider due for each rider nudge at `now`. */
async function oneOfEach(now: Date) {
  const lapsed = await rider('launch-lapsed', { lastRideAt: new Date(now.getTime() - 10 * DAY) });
  const fresh = await rider('launch-first-ride');
  await Rider.collection.updateOne({ _id: new Types.ObjectId(fresh) }, { $set: { createdAt: new Date(now.getTime() - 30 * HOUR) } });
  const searcher = await rider('launch-abandoned');
  await RideSearchSession.create({
    riderId: searcher, pickup: { type: 'Point', coordinates: [79.5, 18] }, dropName: 'Kazipet', checkedAt: new Date(now.getTime() - 30 * MIN),
  });
  return { lapsed, fresh, searcher };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  _setMessagingForTests(null);
  await DeviceToken.deleteMany({}); // not cleared by the shared helper
});

describe('default nudge rules', () => {
  it('adds the missing rules switched off and never touches existing ones', async () => {
    await NudgeRule.create({ code: 'RIDER_COMEBACK', title: 'Miss a ride?', body: 'Mine', trigger: 'rider_inactive_days', threshold: 9, enabled: true });
    await NudgeRule.create({ code: 'IDLE_PILOT', title: 'Riders are nearby', body: 'b', audience: 'pilot', trigger: 'idle_pilot_online', enabled: false });
    await ensureDefaultNudgeRules();
    await Promise.all([ensureDefaultNudgeRules(), ensureDefaultNudgeRules()]);

    const rules = new Map((await NudgeRule.find().lean()).map((r) => [r.code, r]));
    expect([...rules.keys()].sort()).toEqual(['ABANDONED_SEARCH_CHECK', 'IDLE_PILOT', 'RIDER_COMEBACK', 'WELCOME_24H_NO_RIDE']);
    expect(await NudgeRule.countDocuments()).toBe(4);
    expect(rules.get('RIDER_COMEBACK')).toMatchObject({ title: 'Miss a ride?', body: 'Mine', threshold: 9, enabled: true });
    for (const code of ['IDLE_PILOT', 'WELCOME_24H_NO_RIDE', 'ABANDONED_SEARCH_CHECK']) expect(rules.get(code)?.enabled).toBe(false);
  });
});

describe('FCM not initialized', () => {
  it('warns, leaves "last run" alone and uses nothing up, so the nudges still go out once push works', async () => {
    await enableAllButPilot();
    const { searcher } = await oneOfEach(NOON);
    const warn = vi.spyOn(app.log, 'warn');
    withClock(NOON);
    await runNudges(app.log);

    expect(warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('FCM is not initialized'));
    expect(await NudgeRule.countDocuments({ lastRunAt: { $exists: true } })).toBe(0);
    expect(await NotificationSendLog.countDocuments()).toBe(0);
    expect((await RideSearchSession.findOne({ riderId: searcher }).lean())?.nudgedAt).toBeNull();

    const sent = fakeFcm();
    await runNudges(app.log);
    expect(sent.sort()).toEqual(['launch-abandoned', 'launch-first-ride', 'launch-lapsed']);
    expect(await lastRun('RIDER_COMEBACK')).toEqual(NOON);
    expect(await lastRun('IDLE_PILOT')).toBeUndefined(); // disabled rules never run
  });
});

describe('quiet hours (22:00-08:00 IST)', () => {
  it.each(['2026-11-28T22:00:00', '2026-11-29T03:00:00', '2026-11-29T07:59:00'])('no rider nudge at %s', async (time) => {
    const sent = fakeFcm();
    await enableAllButPilot();
    await oneOfEach(at(time));
    withClock(at(time));
    await runNudges(app.log);
    expect(sent).toEqual([]);
    expect(await NudgeRule.countDocuments({ lastRunAt: { $exists: true } })).toBe(0);
  });

  it.each(['2026-11-28T08:00:00', '2026-11-28T21:59:00'])('all three rider nudges go out at %s', async (time) => {
    const sent = fakeFcm();
    await enableAllButPilot();
    await oneOfEach(at(time));
    withClock(at(time));
    await runNudges(app.log);
    expect(sent.sort()).toEqual(['launch-abandoned', 'launch-first-ride', 'launch-lapsed']);
  });

  it('a late-evening search is dropped overnight, not sent the next morning', async () => {
    const sent = fakeFcm();
    await enableAllButPilot();
    const id = await rider('launch-late-search');
    await RideSearchSession.create({ riderId: id, pickup: { type: 'Point', coordinates: [79.5, 18] }, checkedAt: at('2026-11-28T21:50:00') });
    for (const time of ['2026-11-28T22:22:00', '2026-11-29T08:07:00']) {
      vi.useRealTimers();
      withClock(at(time));
      await runNudges(app.log);
    }
    expect(sent).toEqual([]);
  });
});

describe('lapsed riders come from Rider.lastRideAt', () => {
  it('skips riders who never rode, are suspended, or booked since (stale lastRideAt)', async () => {
    const sent = fakeFcm();
    await enableAllButPilot();
    const old = new Date(NOON.getTime() - 10 * DAY);
    await rider('launch-lapsed', { lastRideAt: old });
    await rider('launch-never');
    await rider('launch-suspended', { lastRideAt: old, status: 'suspended' });
    const stale = await rider('launch-stale', { lastRideAt: old });
    await ride(stale, new Date(NOON.getTime() - HOUR));
    withClock(NOON);
    await runNudges(app.log);
    expect(sent).toEqual(['launch-lapsed']);
  });

  it('a run never reads the whole rides or riders collection', async () => {
    fakeFcm();
    await Promise.all([Ride.init(), Rider.init()]);
    await ensureDefaultNudgeRules();
    await NudgeRule.updateOne({ code: 'RIDER_COMEBACK' }, { $set: { enabled: true } });
    await rider('launch-lapsed', { lastRideAt: new Date(NOON.getTime() - 10 * DAY) });
    const db = mongoose.connection.db!;
    await db.command({ profile: 2 });
    try {
      withClock(NOON);
      await runNudges(app.log);
    } finally {
      await db.command({ profile: 0 });
    }
    const plans = await db
      .collection('system.profile')
      .find({ ns: { $in: [`${db.databaseName}.${Ride.collection.name}`, `${db.databaseName}.${Rider.collection.name}`] }, op: { $in: ['query', 'command'] } })
      .toArray();
    await db.dropCollection('system.profile');
    const summary = plans.map((p) => `${String(p.ns).split('.').pop()}: ${p.planSummary}`);
    expect(summary).toContain(`${Rider.collection.name}: IXSCAN { status: 1, lastRideAt: 1 }`);
    expect(summary.some((x) => x.startsWith(Ride.collection.name))).toBe(true);
    expect(summary.filter((x) => x.includes('COLLSCAN'))).toEqual([]);
  });

  it('backfill fills old riders once: last ride date, or null when they never booked', async () => {
    const a = await rider('launch-bf-a');
    const b = await rider('launch-bf-b');
    const kept = await rider('launch-bf-c', { lastRideAt: NOON });
    await Rider.collection.updateMany({ _id: { $in: [new Types.ObjectId(a), new Types.ObjectId(b)] } }, { $unset: { lastRideAt: '' } });
    await ride(a, new Date(NOON.getTime() - 20 * DAY));
    await ride(a, new Date(NOON.getTime() - 9 * DAY));
    await ride(kept, new Date(NOON.getTime() - 9 * DAY));

    expect(await backfillRiderLastRideAt(app.log)).toBe(2);
    expect((await Rider.findById(a).lean())?.lastRideAt).toEqual(new Date(NOON.getTime() - 9 * DAY));
    expect((await Rider.findById(b).lean())?.lastRideAt).toBeNull();
    expect((await Rider.findById(kept).lean())?.lastRideAt).toEqual(NOON);
    expect(await backfillRiderLastRideAt(app.log)).toBe(0);
  });
});
