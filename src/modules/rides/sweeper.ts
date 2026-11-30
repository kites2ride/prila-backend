import type { FastifyInstance } from 'fastify';
import { createLogger } from '../../lib/logger.js';
import { releaseOfferOnCancel } from '../dispatch/batchOffer.js';
import { notifyEvent } from '../push/notificationService.js';
import { Ride } from './model.js';

/**
 * Orphan recovery. A server restart or a crash mid-booking can leave a ride in `requested` / `searching`
 * with nothing running for it, and the rider would be stuck on ACTIVE_RIDE_EXISTS forever. This sweeper:
 *  - ends `searching` rides whose search window ended (plus a grace period) as "no pilot found";
 *  - cancels `requested` rides that never made it to searching (the booking died half-way).
 * It runs once at startup and then every 45 s. Every change is a guarded update, so it is safe to run
 * next to the normal dispatch loop and from several processes.
 */
const EVERY_MS = 45_000;
const SEARCH_GRACE_MS = 15_000;
const REQUESTED_MAX_MS = 2 * 60_000;
const NO_WINDOW_MAX_MS = 15 * 60_000;

let timer: NodeJS.Timeout | undefined;
let logger: ReturnType<typeof createLogger> | null = null;
const log = () => (logger ??= createLogger());

export async function sweepStaleRides(app?: FastifyInstance, now: Date = new Date()): Promise<{ noPilot: number; cancelled: number }> {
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
    if (done) cancelled += 1;
  }

  if (noPilot || cancelled) log().info({ noPilot, cancelled }, 'ride sweeper cleaned up stale rides');
  return { noPilot, cancelled };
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
