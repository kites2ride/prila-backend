import type { FastifyBaseLogger } from 'fastify';
import cron, { type ScheduledTask } from 'node-cron';
import { Pilot, Rider } from '../auth/model.js';
import { Ride } from '../rides/model.js';
import { blockedUserIds, isQuietHours, ruleCooldownMs, sendNudge, type NudgeOutcome } from '../push/notificationService.js';
import { getMessaging } from '../push/service.js';
import { NudgeRule, RideSearchSession } from './model.js';
import { Types } from 'mongoose';

let started = false;
let task: ScheduledTask | undefined;

export async function listNudges() {
  const items = await NudgeRule.find().sort({ createdAt: -1 }).lean();
  return {
    items: items.map((n) => ({
      id: String(n._id),
      code: n.code,
      title: n.title,
      body: n.body,
      audience: n.audience,
      trigger: n.trigger,
      threshold: n.threshold,
      enabled: n.enabled,
      deepLink: n.deepLink,
      lastRunAt: n.lastRunAt,
    })),
  };
}

export async function setNudgeEnabled(id: string, enabled: boolean) {
  const doc = await NudgeRule.findByIdAndUpdate(id, { $set: { enabled } }, { new: true });
  return doc
    ? { id: String(doc._id), enabled: doc.enabled }
    : null;
}

/** Off the :00/:15/:30/:45 marks (everyone else's crons and FCM's own bursts), in IST. */
export const NUDGE_CRON = '7,22,37,52 * * * *';
const PER_RUN_LIMIT = 50;

export function startNudgeCron(log: FastifyBaseLogger) {
  if (started) return;
  started = true;
  // node-cron v4: `noOverlap` skips a tick while the previous run is still going.
  task = cron.schedule(
    NUDGE_CRON,
    () => {
      void runNudges(log).catch((err) => log.warn({ err }, 'nudge cron failed'));
    },
    { timezone: 'Asia/Kolkata', noOverlap: true },
  );
  log.info({ schedule: NUDGE_CRON, tz: 'Asia/Kolkata' }, 'Nudge cron scheduled');
}

export async function stopNudgeCron(): Promise<void> {
  await task?.stop();
  task = undefined;
  started = false;
}

type Rule = { code: string; title: string; body: string; deepLink?: string | null };

async function deliver(role: 'rider' | 'pilot', ids: string[], rule: Rule) {
  const tally: Partial<Record<NudgeOutcome, number>> = {};
  for (const id of ids) {
    const outcome = await sendNudge(role, id, rule);
    tally[outcome] = (tally[outcome] ?? 0) + 1;
    if (outcome === 'quiet_hours') break; // the clock rolled into quiet hours mid-run
  }
  return tally;
}

/**
 * Candidate pilots: online + idle for `threshold` minutes. Users already capped / still inside this rule's
 * cooldown are excluded in the query so the 50-per-run limit never gets eaten by people who cannot be nudged.
 */
async function idlePilotIds(rule: { code: string; threshold?: number | null }): Promise<string[]> {
  const since = new Date(Date.now() - (rule.threshold ?? 30) * 60_000);
  const skip = [...(await blockedUserIds('pilot', { ruleKey: rule.code }))];
  const pilots = await Pilot.find({ online: true, idle: true, status: 'active', updatedAt: { $lte: since }, _id: { $nin: skip } })
    .limit(PER_RUN_LIMIT)
    .select('_id')
    .lean();
  return pilots.map((p) => String(p._id));
}

/**
 * Candidate riders: at least one ride ever, and the LAST ride is older than `threshold` days.
 * Reads `Rider.lastRideAt` through its index, most recently lapsed first. (Not `Rider.updatedAt`, which moves on any
 * profile / device write.) The picked riders are then checked against their rides, because `lastRideAt` is written
 * best-effort at booking and must never cause a "come back" push to someone who has just booked.
 */
async function lapsedRiderIds(rule: { code: string; threshold?: number | null }): Promise<string[]> {
  const cutoff = new Date(Date.now() - (rule.threshold ?? 7) * 86_400_000);
  const skip = await blockedUserIds('rider', { ruleKey: rule.code });
  const lapsed = await Rider.find({ status: 'active', lastRideAt: { $lt: cutoff }, _id: { $nin: [...skip] } })
    .sort({ lastRideAt: -1 })
    .limit(PER_RUN_LIMIT)
    .select('_id')
    .lean();
  if (!lapsed.length) return [];
  const rode = new Set(
    (await Ride.distinct('riderId', { riderId: { $in: lapsed.map((r) => r._id) }, createdAt: { $gte: cutoff } })).map(String),
  );
  return lapsed.map((r) => String(r._id)).filter((id) => !rode.has(id));
}

/** `{dropName}` placeholder in rule copy. No usable drop name -> "Still heading to {dropName}?" becomes "Still heading out?". */
export function fillDropName(text: string, dropName?: string | null): string {
  const name = (dropName ?? '').trim();
  return name
    ? text.replaceAll('{dropName}', name)
    : text.replace(' to {dropName}', ' out').replace('{dropName}', 'your destination');
}

/**
 * WELCOME_24H_NO_RIDE: active riders who signed up 24-48 h ago and still have zero rides. The 30-day rule
 * cooldown (see GUARDRAILS) makes it once-ever: the 24 h window is wider than one cron tick.
 */
async function welcomeRiderIds(rule: { code: string }): Promise<string[]> {
  const now = Date.now();
  const skip = await blockedUserIds('rider', { ruleKey: rule.code });
  const fresh = await Rider.find({
    status: 'active',
    createdAt: { $gte: new Date(now - 48 * 3_600_000), $lte: new Date(now - 24 * 3_600_000) },
  })
    .select('_id')
    .lean();
  const ids = fresh.map((r) => String(r._id)).filter((id) => !skip.has(id));
  if (!ids.length) return [];
  const rode = new Set((await Ride.distinct('riderId', { riderId: { $in: ids.map((i) => new Types.ObjectId(i)) } })).map(String));
  return ids.filter((id) => !rode.has(id)).slice(0, PER_RUN_LIMIT);
}

/**
 * ABANDONED_SEARCH_CHECK: the rider's last estimate was 20-60 min ago, not nudged yet, and no ride was created
 * after it. The session is CLAIMED (`nudgedAt` set, conditionally) before the push, so it can never fire twice,
 * even with two overlapping runs. The cap / cooldown / quiet-hours checks still run inside `sendNudge`.
 */
async function runAbandonedSearch(rule: Rule): Promise<Partial<Record<NudgeOutcome, number>> & { claimed: number; booked: number }> {
  const now = new Date();
  const tally: Partial<Record<NudgeOutcome, number>> & { claimed: number; booked: number } = { claimed: 0, booked: 0 };
  const sessions = await RideSearchSession.find({
    nudgedAt: null,
    checkedAt: { $gte: new Date(now.getTime() - 60 * 60_000), $lte: new Date(now.getTime() - 20 * 60_000) },
  })
    .sort({ checkedAt: 1 })
    .limit(PER_RUN_LIMIT * 2)
    .lean();
  if (!sessions.length) return tally;
  const activeRiders = new Set(
    (await Rider.find({ _id: { $in: sessions.map((x) => x.riderId) }, status: 'active' }).select('_id').lean()).map((r) => String(r._id)),
  );
  for (const sess of sessions) {
    if (tally.claimed >= PER_RUN_LIMIT) break;
    if (!activeRiders.has(String(sess.riderId))) continue;
    if (await Ride.exists({ riderId: sess.riderId, createdAt: { $gt: sess.checkedAt } })) {
      tally.booked++; // already booked after searching: never nudge
      continue;
    }
    const won = await RideSearchSession.findOneAndUpdate({ _id: sess._id, nudgedAt: null }, { $set: { nudgedAt: now } });
    if (!won) continue;
    tally.claimed++;
    const outcome = await sendNudge('rider', String(sess.riderId), {
      code: rule.code,
      title: fillDropName(rule.title, sess.dropName),
      body: fillDropName(rule.body, sess.dropName),
      deepLink: rule.deepLink,
    });
    tally[outcome] = (tally[outcome] ?? 0) + 1;
    if (outcome === 'quiet_hours') break;
  }
  return tally;
}

export async function runNudges(log: FastifyBaseLogger) {
  if (isQuietHours()) {
    log.info('nudges skipped: quiet hours (22:00-08:00 IST)');
    return;
  }
  const rules = await NudgeRule.find({ enabled: true, trigger: { $ne: 'manual' } }).lean();
  if (!rules.length) return;
  if (!getMessaging()) {
    // Nothing can be delivered: leave `lastRunAt` alone (Admin shows it as "Last run") and claim no search sessions.
    log.warn({ rules: rules.map((r) => r.code) }, 'nudges skipped: FCM is not initialized, no push can be sent');
    return;
  }
  for (const rule of rules) {
    let tally: Record<string, number> | null = null;
    let candidates = 0;
    if (rule.trigger === 'abandoned_search') {
      tally = await runAbandonedSearch(rule);
      candidates = tally.claimed ?? 0;
    } else {
      let role: 'rider' | 'pilot' | null = null;
      let ids: string[] = [];
      if (rule.trigger === 'idle_pilot_online') {
        role = 'pilot';
        ids = await idlePilotIds(rule);
      } else if (rule.trigger === 'rider_inactive_days') {
        role = 'rider';
        ids = await lapsedRiderIds(rule);
      } else if (rule.trigger === 'rider_no_ride_24h') {
        role = 'rider';
        ids = await welcomeRiderIds(rule);
      }
      if (!role) continue;
      tally = await deliver(role, ids, rule);
      candidates = ids.length;
    }
    log.info({ code: rule.code, candidates, cooldownMs: ruleCooldownMs(rule.code), ...tally }, 'nudge run');
    await NudgeRule.updateOne({ _id: rule._id }, { $set: { lastRunAt: new Date() } });
  }
}
