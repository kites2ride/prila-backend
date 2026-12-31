import type { FastifyInstance } from 'fastify';
import { env } from '../../config/env.js';
import { createLogger } from '../../lib/logger.js';
import { releaseOfferOnCancel } from '../dispatch/batchOffer.js';
import { notifyEvent } from '../push/notificationService.js';
import { locationStore } from '../dispatch/locationStore.js';
import { Ride, type RideStatus } from './model.js';
import { cancel, finishCompletion } from './service.js';
import { releaseCouponForRide } from '../coupons/service.js';

/**
 * Orphan recovery. A server restart or a crash mid-booking can leave a ride in `requested` / `searching`
 * with nothing running for it, and the rider would be stuck on ACTIVE_RIDE_EXISTS forever. This sweeper:
 *  - ends `searching` rides whose search window ended (plus a grace period) as "no pilot found";
 *  - cancels `requested` rides that never made it to searching (the booking died half-way).
 *  - cancels zombie rides after a pilot was assigned (pilot app died / walked away), see STALE_* below,
 *    through the same `cancel()` an admin uses (zero fee, pilot freed, both apps told).
 *  - settles finished trips whose money was never recorded (see settleFinishedTrips).
 * It runs once at startup and then every 45 s. Every change is a guarded update, so it is safe to run
 * next to the normal dispatch loop and from several processes.
 */
const EVERY_MS = 45_000;
const SEARCH_GRACE_MS = 15_000;
const REQUESTED_MAX_MS = 2 * 60_000;
const NO_WINDOW_MAX_MS = 15 * 60_000;
/**
 * Staleness clock = the LATEST of (a) the ride's `updatedAt`, which every status change (assigned / arriving /
 * arrived / start) and the throttled pilot-location write (every ~12 s while moving) bump, and (b) the pilot's
 * last GPS ping in the live store (stationary pings included). So it restarts at every transition and keeps
 * running only while both the ride and the pilot's phone are silent: a pilot who takes 18 min to reach pickup
 * and marks arrived gets a fresh full window from "arrived".
 */
/** Default: pilot assigned / on the way / at pickup with no ride update and no pilot GPS ping for 25 min (env STALE_PRE_PICKUP_MINUTES). */
export const STALE_PRE_PICKUP_MS = 25 * 60_000;
/** Default: a started trip with 3 h of total silence (env STALE_IN_PROGRESS_MINUTES). A live trip keeps pinging GPS. */
export const STALE_IN_PROGRESS_MS = 180 * 60_000;

/** Effective thresholds (env-tunable in /opt/prila/.env; bounds are enforced by the env schema). */
export const stalePrePickupMs = () => env().STALE_PRE_PICKUP_MINUTES * 60_000;
export const staleInProgressMs = () => env().STALE_IN_PROGRESS_MINUTES * 60_000;

const PRE_PICKUP: RideStatus[] = ['pilot_assigned', 'pilot_arriving', 'pilot_arrived'];

let timer: NodeJS.Timeout | undefined;
let logger: ReturnType<typeof createLogger> | null = null;
const log = () => (logger ??= createLogger());

/**
 * Cancels assigned / started rides that went silent: no status change since `cutoff` AND the assigned
 * pilot has not pinged since `cutoff` (a pilot still sending GPS means the trip is alive).
 */
async function cancelSilentRides(
  app: FastifyInstance,
  statuses: RideStatus[],
  cutoff: Date,
  reasonCode: string,
  reasonText: string,
): Promise<number> {
  const rows = await Ride.find({ status: { $in: statuses }, updatedAt: { $lt: cutoff } })
    .select('_id riderId pilotId status updatedAt')
    .limit(200)
    .lean();
  let n = 0;
  for (const r of rows) {
    const live = r.pilotId ? locationStore.get(String(r.pilotId)) : undefined;
    if (live && live.updatedAt >= cutoff.getTime()) continue;
    try {
      // Only the silent state judged above (e.g. never a trip that was started a moment ago).
      await cancel(app, { id: 'system', role: 'system' }, String(r._id), reasonCode, reasonText, {
        feePaise: 0,
        expect: { status: r.status, pilotId: r.pilotId ? String(r.pilotId) : null },
      });
    } catch {
      continue; // moved on meanwhile (completed / cancelled by someone else): leave it
    }
    n += 1;
    // One greppable ops line per auto-cancel (the ride row also keeps cancelReasonCode + a `system` timeline entry).
    log().warn(
      {
        event: 'ride_auto_cancelled',
        reasonCode,
        rideId: String(r._id),
        pilotId: r.pilotId ? String(r.pilotId) : null,
        fromStatus: r.status,
        lastRideUpdateAt: r.updatedAt ?? null,
        lastPilotPingAt: live ? new Date(live.updatedAt).toISOString() : null,
      },
      `ride sweeper auto-cancelled a silent ride (${reasonCode})`,
    );
    void notifyEvent('RIDE_CANCELLED_BY_PILOT', String(r.riderId), {
      rideId: String(r._id),
      note: 'Your ride was ended by Prila because it was inactive. You were not charged.',
    });
  }
  return n;
}

/** complete() normally settles within a second; this leaves room for a slow one and for the pilot app's own retry. */
const SETTLE_AFTER_MS = 2 * 60_000;
/** Older trips are left for a person to look at. */
const SETTLE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/**
 * A crash or database error right after the trip was marked completed leaves it without a settlement: no commission, no
 * dues, no earnings, unless the pilot's app happens to retry. Runs the same idempotent steps again.
 */
async function settleFinishedTrips(t: number): Promise<number> {
  const rows = await Ride.find({
    status: { $in: ['completed', 'paid'] },
    completedAt: { $gte: new Date(t - SETTLE_MAX_AGE_MS), $lt: new Date(t - SETTLE_AFTER_MS) },
    pilotNetPaise: null,
    pilotId: { $ne: null },
  })
    .select('_id pilotId')
    .sort({ completedAt: -1 })
    .limit(50)
    .lean();
  let n = 0;
  for (const r of rows) {
    const rideId = String(r._id);
    try {
      await finishCompletion(rideId, String(r.pilotId));
      if (await Ride.exists({ _id: r._id, pilotNetPaise: null })) continue; // being settled elsewhere right now
      n += 1;
      log().warn({ event: 'ride_settled_late', rideId }, 'ride sweeper settled a finished trip whose money was not recorded');
    } catch (err) {
      log().error({ event: 'ride_settle_failed', rideId, err }, 'ride sweeper could not settle a finished trip');
    }
  }
  return n;
}

export async function sweepStaleRides(
  app?: FastifyInstance,
  now: Date = new Date(),
): Promise<{ noPilot: number; cancelled: number; staleActive: number; settled: number }> {
  const t = now.getTime();
  let noPilot = 0;
  let cancelled = 0;

  const searching = await Ride.find({
    status: 'searching',
    $or: [
      { searchExpiresAt: { $lt: new Date(t - SEARCH_GRACE_MS) } },
      // Old rows without a search window: fall back to how long ago the search last moved.
      { searchExpiresAt: null, updatedAt: { $lt: new Date(t - NO_WINDOW_MAX_MS) } },
    ],
  })
    .select('_id riderId')
    .limit(200)
    .lean();

  for (const r of searching) {
    const done = await Ride.findOneAndUpdate(
      { _id: r._id, status: 'searching' },
      {
        $set: { status: 'no_pilot_found', currentBatchPilotIds: [], acceptDeadlineAt: null },
        $push: { timeline: { at: now, from: 'searching', to: 'no_pilot_found', actor: 'system', note: 'sweeper' } },
      },
    );
    if (!done) continue;
    noPilot += 1;
    await releaseCouponForRide(r._id).catch(() => undefined);
    if (app) await releaseOfferOnCancel(app, String(r._id)).catch(() => undefined);
    void notifyEvent('NO_PILOT_FOUND', String(r.riderId), { rideId: String(r._id) });
  }

  const requested = await Ride.find({ status: 'requested', createdAt: { $lt: new Date(t - REQUESTED_MAX_MS) } })
    .select('_id')
    .limit(200)
    .lean();
  for (const r of requested) {
    const done = await Ride.findOneAndUpdate(
      { _id: r._id, status: 'requested' },
      {
        $set: { status: 'cancelled_by_system', cancelReasonCode: 'booking_failed' },
        $push: { timeline: { at: now, from: 'requested', to: 'cancelled_by_system', actor: 'system', note: 'sweeper' } },
      },
    );
    if (done) {
      cancelled += 1;
      await releaseCouponForRide(r._id).catch(() => undefined);
    }
  }

  let staleActive = 0;
  if (app) {
    staleActive += await cancelSilentRides(
      app, PRE_PICKUP, new Date(t - stalePrePickupMs()), 'stale_pre_pickup', 'Auto-cancelled: no activity before pickup',
    );
    staleActive += await cancelSilentRides(
      app, ['in_progress'], new Date(t - staleInProgressMs()), 'stale_in_progress', 'Auto-cancelled: no activity during trip',
    );
  }

  const settled = await settleFinishedTrips(t);

  if (noPilot || cancelled || staleActive) log().info({ noPilot, cancelled, staleActive }, 'ride sweeper cleaned up stale rides');
  return { noPilot, cancelled, staleActive, settled };
}

export function startRideSweeper(app: FastifyInstance) {
  stopRideSweeper();
  const run = () => void sweepStaleRides(app).catch((err) => log().warn({ err }, 'ride sweeper failed'));
  run(); // startup: a restart never leaves a rider trapped
  timer = setInterval(run, EVERY_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

export function stopRideSweeper() {
  if (timer) clearInterval(timer);
  timer = undefined;
}
