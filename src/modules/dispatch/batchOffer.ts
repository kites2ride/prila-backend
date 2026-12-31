import { releaseCouponForRide } from '../coupons/service.js';
import type { FastifyInstance } from 'fastify';
import { Types } from 'mongoose';
import { blockedPilotIds } from '../rides/cancelPolicy.js';
import { isMaintenanceOn } from '../app/maintenance.js';
import { Ride } from '../rides/model.js';
import { assertTransition } from '../rides/stateMachine.js';
import { shakthiSearchAllowed } from '../shakthi/service.js';
import { findCandidates } from './candidates.js';
import { getDispatchConfig } from './config.js';
import { locationStore } from './locationStore.js';
import { markDirty } from './persistence.js';
import { dispatchStats } from './stats.js';
import type { DispatchLogEntry } from './types.js';
import {
  dataOnlyRideOffersEnabled,
  notifyEvent,
  pushIncomingRide,
  pushRideRequestDismiss,
} from '../push/notificationService.js';

/**
 * Batch dispatch (H3 cells + first-accept-wins):
 * Offer to up to batchSize idle pilots in nearby rings at once.
 * Whoever accepts first gets the ride; others get ride:offer_taken and the card clears.
 * Pilots already offered / on_ride are never included.
 */
export async function runBatchOffer(
  app: FastifyInstance,
  rideId: string,
) {
  // Claim the next dispatch generation. Every write below is conditioned on it, and every timer this loop
  // sets carries it, so an older loop's timers (after a restart, a boost, a pilot cancel) do nothing.
  const claimed = await Ride.findOneAndUpdate(
    { _id: rideId, status: 'searching' },
    { $inc: { dispatchGen: 1 } },
    { returnDocument: 'after' },
  );
  if (!claimed) return;
  const gen = claimed.dispatchGen ?? 1;
  const ride = claimed;

  const cfg = await getDispatchConfig();
  const searchExpired =
    (ride.searchExpiresAt && ride.searchExpiresAt.getTime() < Date.now()) ||
    // Measured from the current search (a pilot cancelling restarts the clock).
    Date.now() - new Date(ride.searchStartedAt ?? ride.createdAt ?? Date.now()).getTime() > cfg.maxSearchSec * 1000;

  if (searchExpired) {
    await markNoPilot(rideId);
    emitRider(app, String(ride.riderId), 'ride:no_pilot_found', { rideId });
    await appendLog(rideId, { at: new Date().toISOString(), event: 'no_pilot_found', note: 'max_search' });
    return;
  }
  // Maintenance drains: never a new batch of offers. An offer already out can still be accepted until it times out;
  // the next batch (or a new search: booking retry, pilot-cancel rematch) ends here as "no pilot found".
  if (await isMaintenanceOn()) {
    await markNoPilot(rideId);
    emitRider(app, String(ride.riderId), 'ride:no_pilot_found', { rideId });
    await appendLog(rideId, { at: new Date().toISOString(), event: 'no_pilot_found', note: 'maintenance' });
    return;
  }

  // Every way back into a search ends up here: a rider blocked (or no longer eligible) since booking gets no woman pilot.
  if (!(await shakthiSearchAllowed(ride))) {
    await markNoPilot(rideId);
    emitRider(app, String(ride.riderId), 'ride:no_pilot_found', { rideId });
    await appendLog(rideId, { at: new Date().toISOString(), event: 'no_pilot_found', note: 'shakthi_ineligible' });
    return;
  }

  const coords = ride.pickup?.location?.coordinates ?? [79.5941, 17.9689];
  const lng = coords[0] ?? 79.5941;
  const lat = coords[1] ?? 17.9689;
  const exclude = [
    ...(ride.offeredPilotIds ?? []).map(String),
    ...(ride.skippedPilotIds ?? []).map(String),
    ...(await blockedPilotIds(ride.riderId)), // pilots this rider cancelled on in the last 30 min
  ];

  emitRider(app, String(ride.riderId), 'dispatch:searching', { rideId });

  // The pilots are claimed (idle -> offered for THIS ride) inside findCandidates, in the same synchronous step
  // that picks them: no await in between, so a parallel search can never be handed the same pilot.
  const deadline = new Date(Date.now() + cfg.offerTimeoutSec * 1000);
  const { candidates: claimedPilots, log } = await findCandidates({
    pickupLat: lat,
    pickupLng: lng,
    serviceType: ride.serviceType ?? 'bike',
    excludePilotIds: exclude,
    shakthiRequested: ride.shakthiRequested === true,
    riderIsFemale: ride.riderGender === 'female',
    claim: { rideId, deadlineMs: deadline.getTime() },
  });
  // From here on every early exit must give the claimed pilots back (only ones still offered for this ride).
  const release = () => {
    for (const c of claimedPilots) {
      if (locationStore.releaseOffer(c.pilotId, rideId)) markDirty(c.pilotId);
    }
  };
  try {
    await appendLog(rideId, log);
  } catch (err) {
    release();
    throw err;
  }

  if (!claimedPilots.length) {
    emitRider(app, String(ride.riderId), 'dispatch:matching', { rideId, waiting: true });
    scheduleDispatch(app, cfg.researchDelaySec * 1000, async () => {
      const cur = await Ride.findById(rideId).select('status dispatchGen').lean();
      if (cur?.status === 'searching' && (cur.dispatchGen ?? 0) === gen) await runBatchOffer(app, rideId);
    });
    return;
  }

  const ids = claimedPilots.map((c) => new Types.ObjectId(c.pilotId));
  for (const c of claimedPilots) markDirty(c.pilotId);

  // Only if this loop is still the current one and the ride is still searching: otherwise a late loop would
  // overwrite a newer deadline or re-offer a ride someone just accepted.
  let opened;
  try {
    opened = await Ride.findOneAndUpdate(
      { _id: rideId, status: 'searching', dispatchGen: gen },
      {
        $addToSet: { offeredPilotIds: { $each: ids } },
        $set: { acceptDeadlineAt: deadline, currentBatchPilotIds: ids },
        $inc: { matchingAttempt: 1 },
      },
    );
  } catch (err) {
    release();
    throw err;
  }
  if (!opened) {
    // Superseded or no longer searching: give the pilots we just claimed their lock back.
    release();
    return;
  }

  emitRider(app, String(ride.riderId), 'dispatch:matching', { rideId });

  const { estimatePilotNetPaise } = await import('../ledger/service.js');
  const pilotNetPaise = await estimatePilotNetPaise(ride).catch(() => null);
  const payload = buildOfferPayload(ride, deadline, cfg.offerTimeoutSec, pilotNetPaise);

  // A pilot picked above may have gone offline before the offer was written: withdraw it instead of ringing them.
  const holds = (id: string) => {
    const p = locationStore.get(id);
    return p?.online === true && p.offerRideId === rideId;
  };
  for (const c of claimedPilots.filter((p) => !holds(p.pilotId))) await withdrawOffer(app, c.pilotId, rideId);
  const candidates = claimedPilots.filter((c) => holds(c.pilotId));

  for (const c of candidates) {
    emitPilot(app, c.pilotId, 'ride:offer', payload);
  }
  if (!candidates.length) {
    // Nobody left to ring. The timer below still runs: it does nothing if the withdrawal already moved the ride on.
  } else if (dataOnlyRideOffersEnabled()) {
    // Data-only, 22 s TTL: the pilot app's background handler rings and posts the alert.
    pushIncomingRide(candidates, {
      rideId,
      serviceType: String(ride.serviceType),
      farePaise: Number(ride.fareTotalPaise ?? 0),
      pilotNetPaise: pilotNetPaise ?? undefined,
      paymentMethod: String(ride.paymentMethod ?? 'cash'),
      pickupName: ride.pickup?.name ?? '',
      dropName: ride.drop?.name ?? '',
      tripDistM: Number(ride.distanceM ?? 0),
      expiresAt: deadline.toISOString(),
    });
  } else {
    void import('../push/devices.js').then((m) =>
      m.pushRideOffer(
        candidates.map((c) => c.pilotId),
        rideId,
      ),
    );
  }

  await appendLog(rideId, {
    at: new Date().toISOString(),
    event: 'batch_offer',
    pilotIds: candidates.map((c) => c.pilotId),
    candidateCount: candidates.length,
  });

  const offeredIds = candidates.map((c) => c.pilotId);
  scheduleDispatch(app, cfg.offerTimeoutSec * 1000 + 200, () => onBatchTimeout(app, rideId, offeredIds, gen));
}

type OfferRide = {
  serviceType?: unknown;
  pickup?: unknown;
  drop?: unknown;
  distanceM?: unknown;
  fareTotalPaise?: unknown;
};

/** The `ride:offer` socket payload; shared by the live batch and the on-reconnect replay. */
function buildOfferPayload(ride: OfferRide, deadline: Date, offerTimeoutSec: number, pilotNetPaise: number | null) {
  return {
    rideId: String((ride as { _id?: unknown })._id ?? ''),
    serviceType: ride.serviceType,
    pickup: ride.pickup,
    drop: ride.drop,
    distanceM: ride.distanceM,
    pilotNetPaise,
    fareTotalPaise: ride.fareTotalPaise,
    estFarePaise: ride.fareTotalPaise,
    acceptTimeoutSec: offerTimeoutSec,
    acceptDeadlineAt: deadline.toISOString(),
    expiresAt: deadline.toISOString(),
  };
}

/**
 * The offer this pilot can still accept right now (they are in the open batch and its deadline is in the
 * future), as the `ride:offer` payload; null when there is none. Used to show it at once to a pilot whose
 * socket reconnects mid-offer.
 */
export async function pendingOfferPayload(pilotId: string, now = Date.now()) {
  const ride = await Ride.findOne({
    status: 'searching',
    currentBatchPilotIds: new Types.ObjectId(pilotId),
    acceptDeadlineAt: { $gt: new Date(now) },
  });
  if (!ride?.acceptDeadlineAt) return null;
  const cfg = await getDispatchConfig();
  const { estimatePilotNetPaise } = await import('../ledger/service.js');
  const pilotNetPaise = await estimatePilotNetPaise(ride).catch(() => null);
  return buildOfferPayload(ride, ride.acceptDeadlineAt, cfg.offerTimeoutSec, pilotNetPaise);
}

/**
 * Dispatch timers (offer timeout, re-search). Tracked so a closing app clears them instead of letting
 * them hit a closed database, and failures are logged rather than left as unhandled rejections.
 */
const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

export function scheduleDispatch(app: FastifyInstance, ms: number, task: () => Promise<unknown>) {
  const t = setTimeout(() => {
    pendingTimers.delete(t);
    task().catch((err) => app.log.warn({ err }, 'dispatch timer failed'));
  }, ms);
  pendingTimers.add(t);
}

/** On app close: drop every scheduled dispatch timer. A stopping process loses them anyway; the ride sweeper closes rides left searching. */
export function clearDispatchTimers() {
  for (const t of pendingTimers) clearTimeout(t);
  pendingTimers.clear();
}

async function onBatchTimeout(
  app: FastifyInstance,
  rideId: string,
  offeredIds: string[],
  gen: number,
) {
  // Close this offer only if it is still the current one; a stale timer must not touch a newer batch.
  const closed = await Ride.findOneAndUpdate(
    { _id: rideId, status: 'searching', dispatchGen: gen },
    { $set: { currentBatchPilotIds: [], acceptDeadlineAt: null } },
  );
  if (!closed) return;
  dispatchStats.recordTimeout();

  for (const id of offeredIds) {
    // Only a pilot still offered for THIS ride is released; one already on another ride/offer is left alone.
    if (locationStore.releaseOffer(id, rideId)) {
      markDirty(id);
      emitPilot(app, id, 'ride:offer_cancelled', { rideId, reason: 'timeout' });
    }
  }
  pushRideRequestDismiss(offeredIds, rideId); // stop any phone still ringing

  await appendLog(rideId, {
    at: new Date().toISOString(),
    event: 'batch_timeout',
    pilotIds: offeredIds,
  });

  await runBatchOffer(app, rideId);
}

/** The pilot went offline: take back every offer they still hold. */
export async function withdrawPilotOffers(app: FastifyInstance, pilotId: string) {
  const held = await Ride.find({ status: 'searching', currentBatchPilotIds: new Types.ObjectId(pilotId) }).select('_id').lean();
  for (const r of held) await withdrawOffer(app, pilotId, String(r._id));
}

/**
 * Takes one pilot out of a ride's open offer (same release as a timeout, for this pilot only). The offer lives on the
 * ride document and accept requires the pilot to be in it, so exactly one of the two wins. When nobody is left in the
 * batch the next one goes out now instead of at the deadline.
 */
async function withdrawOffer(app: FastifyInstance, pilotId: string, rideId: string) {
  const me = new Types.ObjectId(pilotId);
  const ride = await Ride.findOneAndUpdate(
    { _id: rideId, status: 'searching', currentBatchPilotIds: me },
    {
      $pull: { currentBatchPilotIds: me },
      $push: { dispatchLog: { at: new Date().toISOString(), event: 'offer_withdrawn', pilotIds: [pilotId], note: 'pilot_offline' } },
    },
    { returnDocument: 'after' },
  );
  if (locationStore.releaseOffer(pilotId, rideId)) markDirty(pilotId);
  if (!ride) return; // accepted, timed out or already withdrawn
  emitPilot(app, pilotId, 'ride:offer_cancelled', { rideId, reason: 'pilot_offline' });
  pushRideRequestDismiss([pilotId], rideId); // stop a phone still ringing

  if (ride.currentBatchPilotIds?.length) return; // other pilots can still take it
  // The rollback path (dispatch.enabled=false) has no generations to retire its timer with: that timer goes on alone.
  if (!(await getDispatchConfig()).enabled) return;
  // Close the empty batch exactly once: the new generation retires its timeout timer, and if that timer closed it
  // first (deadline already cleared) the timer is the one that carries on.
  const closed = await Ride.updateOne(
    {
      _id: rideId,
      status: 'searching',
      dispatchGen: ride.dispatchGen,
      currentBatchPilotIds: { $size: 0 },
      acceptDeadlineAt: { $ne: null },
    },
    { $set: { acceptDeadlineAt: null }, $inc: { dispatchGen: 1 } },
  );
  if (closed.modifiedCount) scheduleDispatch(app, 0, () => runBatchOffer(app, rideId));
}

/** After first accept: release other offered pilots and notify taken. */
export function releaseOtherOffers(
  app: FastifyInstance,
  rideId: string,
  winnerPilotId: string,
  offeredPilotIds: string[],
) {
  for (const id of offeredPilotIds) {
    if (id === winnerPilotId) continue;
    if (locationStore.releaseOffer(id, rideId)) markDirty(id);
    emitPilot(app, id, 'ride:offer_taken', { rideId });
    pushRideRequestDismiss([id], rideId);
  }
}

export async function releaseOfferOnCancel(app: FastifyInstance, rideId: string) {
  const ride = await Ride.findById(rideId);
  if (!ride) return;
  await Ride.updateOne({ _id: rideId }, { $set: { currentBatchPilotIds: [] } });
  for (const id of ride.offeredPilotIds ?? []) {
    const pid = String(id);
    if (locationStore.releaseOffer(pid, rideId)) {
      markDirty(pid);
      emitPilot(app, pid, 'ride:offer_cancelled', { rideId, reason: 'cancelled' });
    }
    pushRideRequestDismiss([pid], rideId);
  }
}

async function markNoPilot(rideId: string) {
  const current = await Ride.findById(rideId);
  if (!current || current.status !== 'searching') return;
  assertTransition('searching', 'no_pilot_found');
  const moved = await Ride.findOneAndUpdate(
    { _id: rideId, status: 'searching' },
    {
      $set: { status: 'no_pilot_found' },
      $push: {
        timeline: {
          at: new Date(),
          from: 'searching',
          to: 'no_pilot_found',
          actor: 'system',
        },
      },
    },
  );
  if (!moved) return;
  dispatchStats.recordNoPilot();
  await releaseCouponForRide(rideId).catch(() => undefined);
  void notifyEvent('NO_PILOT_FOUND', String(current.riderId), { rideId });
}

async function appendLog(rideId: string, entry: DispatchLogEntry) {
  await Ride.updateOne({ _id: rideId }, { $push: { dispatchLog: entry } });
}

function emitPilot(app: FastifyInstance, pilotId: string, event: string, payload: unknown) {
  try {
    app.io?.of('/pilot').to(`pilot:${pilotId}`).emit(event, payload);
  } catch {
    /* optional in tests */
  }
}

function emitRider(app: FastifyInstance, riderId: string, event: string, payload: unknown) {
  try {
    app.io?.of('/rider').to(`rider:${riderId}`).emit(event, payload);
  } catch {
    /* optional */
  }
}
