import { releaseCouponForRide } from '../coupons/service.js';
import type { FastifyInstance } from 'fastify';
import { Types } from 'mongoose';
import { blockedPilotIds } from '../rides/cancelPolicy.js';
import { Ride } from '../rides/model.js';
import { assertTransition } from '../rides/stateMachine.js';
import { findCandidates } from './candidates.js';
import { getDispatchConfig } from './config.js';
import { locationStore } from './locationStore.js';
import { markDirty } from './persistence.js';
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

  const coords = ride.pickup?.location?.coordinates ?? [79.5941, 17.9689];
  const lng = coords[0] ?? 79.5941;
  const lat = coords[1] ?? 17.9689;
  const exclude = [
    ...(ride.offeredPilotIds ?? []).map(String),
    ...(ride.skippedPilotIds ?? []).map(String),
    ...(await blockedPilotIds(ride.riderId)), // pilots this rider cancelled on in the last 30 min
  ];

  emitRider(app, String(ride.riderId), 'dispatch:searching', { rideId });

  const { candidates, log } = await findCandidates({
    pickupLat: lat,
    pickupLng: lng,
    serviceType: ride.serviceType ?? 'bike',
    excludePilotIds: exclude,
    shakthiRequested: ride.shakthiRequested === true,
    riderIsFemale: ride.riderGender === 'female',
  });
  await appendLog(rideId, log);

  if (!candidates.length) {
    emitRider(app, String(ride.riderId), 'dispatch:matching', { rideId, waiting: true });
    setTimeout(() => {
      void (async () => {
        const cur = await Ride.findById(rideId).select('status dispatchGen').lean();
        if (cur?.status === 'searching' && (cur.dispatchGen ?? 0) === gen) await runBatchOffer(app, rideId);
      })();
    }, cfg.researchDelaySec * 1000);
    return;
  }

  const deadline = new Date(Date.now() + cfg.offerTimeoutSec * 1000);
  const ids = candidates.map((c) => new Types.ObjectId(c.pilotId));

  for (const c of candidates) {
    locationStore.setStatus(c.pilotId, 'offered', {
      offerRideId: rideId,
      offerExpiresAt: deadline.getTime(),
    });
    markDirty(c.pilotId);
  }

  // Only if this loop is still the current one and the ride is still searching: otherwise a late loop would
  // overwrite a newer deadline or re-offer a ride someone just accepted.
  const opened = await Ride.findOneAndUpdate(
    { _id: rideId, status: 'searching', dispatchGen: gen },
    {
      $addToSet: { offeredPilotIds: { $each: ids } },
      $set: { acceptDeadlineAt: deadline, currentBatchPilotIds: ids },
      $inc: { matchingAttempt: 1 },
    },
  );
  if (!opened) {
    // Superseded or no longer searching: give the pilots we just marked "offered" their lock back.
    for (const c of candidates) {
      const live = locationStore.get(c.pilotId);
      if (live?.status === 'offered' && live.offerRideId === rideId) {
        locationStore.setStatus(c.pilotId, 'idle');
        markDirty(c.pilotId);
      }
    }
    return;
  }

  emitRider(app, String(ride.riderId), 'dispatch:matching', { rideId });

  const { estimatePilotNetPaise } = await import('../ledger/service.js');
  const pilotNetPaise = await estimatePilotNetPaise(ride).catch(() => null);
  const payload = {
    rideId,
    serviceType: ride.serviceType,
    pickup: ride.pickup,
    drop: ride.drop,
    distanceM: ride.distanceM,
    pilotNetPaise,
    fareTotalPaise: ride.fareTotalPaise,
    estFarePaise: ride.fareTotalPaise,
    acceptTimeoutSec: cfg.offerTimeoutSec,
    acceptDeadlineAt: deadline.toISOString(),
    expiresAt: deadline.toISOString(),
  };

  for (const c of candidates) {
    emitPilot(app, c.pilotId, 'ride:offer', payload);
  }
  if (dataOnlyRideOffersEnabled()) {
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

  setTimeout(() => {
    void onBatchTimeout(
      app,
      rideId,
      candidates.map((c) => c.pilotId),
      gen,
    );
  }, cfg.offerTimeoutSec * 1000 + 200);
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

  for (const id of offeredIds) {
    const live = locationStore.get(id);
    if (live?.status === 'offered' && live.offerRideId === rideId) {
      locationStore.setStatus(id, 'idle');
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

/** After first accept: release other offered pilots and notify taken. */
export function releaseOtherOffers(
  app: FastifyInstance,
  rideId: string,
  winnerPilotId: string,
  offeredPilotIds: string[],
) {
  for (const id of offeredPilotIds) {
    if (id === winnerPilotId) continue;
    const live = locationStore.get(id);
    if (live?.status === 'offered' && live.offerRideId === rideId) {
      locationStore.setStatus(id, 'idle');
      markDirty(id);
    }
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
    const live = locationStore.get(pid);
    if (live?.offerRideId === rideId) {
      locationStore.setStatus(pid, 'idle');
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
