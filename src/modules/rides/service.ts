import { randomBytes, randomInt, createHmac } from 'node:crypto';
import { limitEstimate, round4 } from '../maps/service.js';
import type { FastifyInstance } from 'fastify';
import { Types } from 'mongoose';
import { env } from '../../config/env.js';
import { HEAVY_QUERY_MAX_MS } from '../../lib/db.js';
import { AppError } from '../../lib/errors.js';
import { AdminAuditLog, City, FareRule } from '../app/model.js';
import { Pilot, Rider } from '../auth/model.js';
import { isCustomerProfileComplete } from '../auth/riderProfile.js';
import { generateRideCode, getOrCreateUserRidePin, hashRidePin, MAX_START_PIN_ATTEMPTS, verifyRidePin } from '../auth/ridePin.js';
import { getCustomerOfferConfig, resolveCity } from '../app/service.js';
import { assertNotInMaintenance, getMaintenanceState } from '../app/maintenance.js';
import { CouponRule, LegacyCouponRedemption } from '../coupons/model.js';
import {
  evaluateCoupon,
  reacquireCouponForRide,
  redeemCouponForRide,
  releaseCouponForRide,
  reserveCoupon,
  type CouponEvaluation,
} from '../coupons/service.js';
import { applyCoupon, calculateFare, computeWaitingCharge } from './fare.js';
import { WAITING_DEFAULTS } from './fareDefaults.js';
import { reverse as reverseGeocode, routeForEstimate } from '../maps/service.js';
import { isRealPlaceName } from '../places/service.js';
import { assertServiceBookable } from '../services/service.js';
import { notifyEvent } from '../push/notificationService.js';
import { maskPhone, normalizePhone, recordFlag } from '../fraud/service.js';
import { RideSearchSession } from '../nudges/model.js';
import { haversineM } from './geo.js';
import { assertPilotInServiceArea, assertTripInServiceArea } from '../zones/service.js';
import {
  getDispatchConfig,  
  getSurgeMultiplier,
  ingestPilotLocation,
  markDirty,
  markPilotIdle,
  markPilotOffline,
  markPilotOnRide,
  recordDemand,
  releaseOfferOnCancel,
  releaseOtherOffers,
  runBatchOffer,
  scheduleDispatch,
  setLiveOnline,
  withdrawPilotOffers,
} from '../dispatch/index.js';
import { locationStore } from '../dispatch/locationStore.js';
import { dispatchStats } from '../dispatch/stats.js';
import { pastPlaceForPilot } from './pastPlace.js';
import { billCancelDues, cancelDueFields, cancelDuesFor, releaseCancelDues, syncCancelDues } from './cancelDues.js';
import { SHAKTHI_MISMATCH_REASON, assignedAt, blockPilotForRider, blockedPilotIds, calculateCancellationFee, isPilotFaultReason } from './cancelPolicy.js';
import { assertShakthiEligible, recordMaleRiderStrike, reportIdentityMismatch, shakthiSearchAllowed, shakthiAvailability as shakthiAvailabilityFor, shakthiVisibleTo } from '../shakthi/service.js';
import { findCandidatePilots, getCustomerFlags, getMatchingConfig } from './matching.js';
import { BREADCRUMB_MAX, Ride, RideQuote, type RideStatus } from './model.js';
import { summarizeTrip } from './tripStats.js';
import {
  CRUMB_EVERY_MS,
  CRUMB_HEARTBEAT_MS,
  CRUMB_MIN_MOVE_M,
  LOCATION_WRITE_EVERY_MS,
  forgetRidePing,
  getActiveTrip,
  invalidateActiveTrip,
  pingStateFor,
} from './activeTrip.js';
import { flagMockLocation, invalidatePilotProfile } from '../dispatch/intake.js';
import {
  ACTIVE_PILOT_STATUSES,
  ACTIVE_RIDER_STATUSES,
  assertTransition,
  canTransition,
} from './stateMachine.js';

function signQuote(payload: string) {
  return createHmac('sha256', env().QUOTE_TOKEN_SECRET).update(payload).digest('hex');
}

/**
 * Online (UPI) payment is gated until a signed payment-gateway webhook can mark rides paid server-side:
 * without it a rider could claim "paid" for free. Cash is always available.
 */
export function assertPaymentMethodAvailable(method: string) {
  if (method === 'upi' && !env().UPI_PAYMENTS_ENABLED) {
    throw new AppError('PAYMENT_METHOD_UNAVAILABLE', 'Online payment is not available yet. Please pay in cash.', 400);
  }
}

function point(lng: number, lat: number) {
  return { type: 'Point' as const, coordinates: [lng, lat] };
}

async function appendTimeline(
  rideId: Types.ObjectId,
  from: string | undefined,
  to: string,
  actor: 'rider' | 'pilot' | 'system' | 'admin',
  actorId?: string,
) {
  await Ride.updateOne(
    { _id: rideId },
    {
      $push: {
        timeline: {
          at: new Date(),
          from,
          to,
          actor,
          actorId,
        },
      },
    },
  );
}

async function transition(
  rideId: string,
  expected: RideStatus | RideStatus[],
  next: RideStatus,
  patch: Record<string, unknown>,
  actor: 'rider' | 'pilot' | 'system' | 'admin',
  actorId?: string,
  /** Optional `$inc` applied in the SAME atomic update as the status change (so a retry can never add twice). */
  inc?: Record<string, number>,
  /** Extra conditions the ride must still meet at write time (e.g. the same pilot the caller read). */
  guard?: Record<string, unknown>,
) {
  const expectedList = Array.isArray(expected) ? expected : [expected];
  const current = await Ride.findById(rideId);
  if (!current) throw new AppError('NOT_FOUND', 'Ride not found', 404);
  if (!expectedList.includes(current.status as RideStatus)) {
    throw new AppError('RIDE_STATE_INVALID', `Expected ${expectedList.join('|')}, got ${current.status}`, 409);
  }
  assertTransition(current.status as RideStatus, next);

  let updated;
  try {
    updated = await Ride.findOneAndUpdate(
      { ...guard, _id: rideId, status: { $in: expectedList } },
      {
        $set: { status: next, ...patch },
        ...(inc ? { $inc: inc } : {}),
        $push: {
          timeline: {
            at: new Date(),
            from: current.status,
            to: next,
            actor,
            actorId,
          },
        },
      },
      { returnDocument: 'after' },
    );
  } catch (err) {
    // The one-live-ride-per-rider / per-pilot unique index refused this (e.g. reopening an old ride after a new booking).
    if (isDuplicateKey(err)) throw activeRideConflict(current.pilotId ? 'pilot' : 'rider');
    throw err;
  }
  if (!updated) throw new AppError('RIDE_STATE_INVALID', 'Concurrent update — retry', 409);
  // The pilot's cached trip (status, pickup) is out of date now; the next GPS ping re-reads it once.
  invalidateActiveTrip(updated.pilotId ? String(updated.pilotId) : current.pilotId ? String(current.pilotId) : null);
  if (!updated.isActive) forgetRidePing(rideId);
  // The ride will not happen: give the coupon use back (idempotent).
  if (COUPON_RELEASE_STATUSES.includes(next)) await releaseCouponForRide(rideId).catch(() => undefined);
  return updated;
}

const COUPON_RELEASE_STATUSES: RideStatus[] = ['no_pilot_found', 'cancelled_by_system', 'cancelled_by_pilot', 'cancelled_by_rider'];

type TripPoint = { lat: number; lng: number; name?: string; address?: string };

/**
 * The drop must carry a real place name (it feeds the rider's recents). When the app sent none or a
 * placeholder, reverse-geocode the exact coordinates; if Google has nothing, the name stays empty
 * (never "Pinned location") and the place simply won't show up in recents.
 */
async function withRealPlace(riderId: string, p: TripPoint): Promise<TripPoint> {
  if (isRealPlaceName(p.name)) return p;
  let address = p.address?.trim() || null;
  if (!address) {
    try {
      address = (await reverseGeocode(riderId, { lat: p.lat, lng: p.lng })).address;
    } catch {
      address = null; // maps down / rate limited: booking must still work
    }
  }
  return { ...p, name: address ? (address.split(',')[0]?.trim() ?? '') : '', address: address ?? '' };
}

/**
 * Server-side pricing city for a pickup point: same lookup the bootstrap uses (zone polygon, then
 * nearest enabled city within 50 km). `hint` (the app's cityId) is used only when that finds nothing,
 * and only if it is an enabled city; otherwise the first enabled city. Never lets a rider pick a cheaper city.
 */
async function resolvePricingCityId(lat: number, lng: number, hint?: string): Promise<string> {
  const resolved = await resolveCity(lat, lng);
  if (resolved && (resolved as { enabled?: boolean }).enabled !== false) return String(resolved._id);
  if (hint && /^[a-f\d]{24}$/i.test(hint)) {
    const hinted = await City.exists({ _id: hint, enabled: true });
    if (hinted) return String(hinted._id);
  }
  const city = await City.findOne({ enabled: true }).select('_id').lean();
  if (!city) throw new AppError('NO_CITY', 'No serviceable city', 400);
  return String(city._id);
}

export async function estimate(riderId: string, body: {
  serviceType: string;
  pickup: { lat: number; lng: number; name?: string; address?: string };
  drop: { lat: number; lng: number; name?: string; address?: string };
  cityId?: string;
  couponCode?: string;
  shakthiRequested?: boolean;
  shakti?: boolean;
}) {
  // Per-rider limit first, then hidden / Coming Soon / disabled services (cheap checks, before any Google call).
  await limitEstimate(riderId);
  await assertServiceBookable(body.serviceType);
  // ~11 m precision: the same spot always hits the route cache instead of paying for a new Google call.
  body = {
    ...body,
    pickup: { ...body.pickup, lat: round4(body.pickup.lat), lng: round4(body.pickup.lng) },
    drop: { ...body.drop, lat: round4(body.drop.lat), lng: round4(body.drop.lng) },
  };
  const flags = await getCustomerFlags();
  const matching = await getMatchingConfig();

  // Geo-fence first (before any paid Google call). When enforced, the city comes from the pickup zone.
  const zoneCityId = await assertTripInServiceArea(
    { lat: body.pickup.lat, lng: body.pickup.lng },
    { lat: body.drop.lat, lng: body.drop.lng },
    body.serviceType,
  );
  body = { ...body, drop: (await withRealPlace(riderId, body.drop)) as typeof body.drop };
  // Pricing city is always resolved on the server from the pickup point (zone, else nearest city).
  // A client-supplied cityId is never trusted for fares: it is only a fallback hint when nothing resolves.
  const cityId = zoneCityId ?? (await resolvePricingCityId(body.pickup.lat, body.pickup.lng, body.cityId));

  // One Compute Routes call per estimate (cached per pickup/drop/mode); falls back to
  // straight-line distance if Google is off/down. Reused for the ride — never recomputed live.
  const route = await routeForEstimate(
    { lat: body.pickup.lat, lng: body.pickup.lng },
    { lat: body.drop.lat, lng: body.drop.lng },
    body.serviceType,
  );
  const { distanceM, durationSec, normalDurationSec } = route;

  // Prila Shakthi: same fare as the regular ride (no pink tax), gated strictly on the server.
  const shakthiRequested = Boolean(body.shakthiRequested ?? body.shakti);
  if (shakthiRequested) await assertShakthiEligible(riderId, cityId, body.serviceType);
  const shakthiAvailability =
    (await shakthiVisibleTo(riderId, cityId)) ? await shakthiAvailabilityFor(cityId) : undefined;

  // Live "few pilots nearby" surge is read once here and snapshotted into the quote
  // (never re-read at book/complete). It is applied before the coupon and inside the
  // city's price cap - see calculateFare.
  const liveSurge = await getSurgeMultiplier(cityId, body.pickup.lat, body.pickup.lng);
  const fare = await calculateFare({
    cityId,
    serviceType: body.serviceType,
    distanceM,
    durationSec,
    normalDurationSec,
    liveSurge,
    couponCode: body.couponCode,
    riderId,
    flags,
  });
  void recordDemand(cityId, body.pickup.lat, body.pickup.lng, riderId);

  const quoteId = randomBytes(16).toString('hex');
  const expiresAt = new Date(Date.now() + matching.quoteTtlSec * 1000);
  const signature = signQuote(`${quoteId}:${riderId}:${fare.totalPaise}:${expiresAt.toISOString()}`);

  await RideQuote.create({
    quoteId,
    riderId: new Types.ObjectId(riderId),
    cityId: new Types.ObjectId(cityId),
    serviceType: body.serviceType,
    pickup: {
      name: body.pickup.name,
      address: body.pickup.address,
      location: point(body.pickup.lng, body.pickup.lat),
    },
    drop: {
      name: body.drop.name,
      address: body.drop.address,
      location: point(body.drop.lng, body.drop.lat),
    },
    distanceM,
    durationSec,
    routePolyline: route.polyline,
    routeSource: route.source,
    fare,
    expiresAt,
    couponCode: fare.couponCode,
    shakthiRequested,
    signature,
  } as never);

  const cancelDuesPaise = await cancelDuesFor(riderId);

  // Remember the search so the 20-minute "still heading there?" nudge can fire. Never blocks or fails an estimate.
  void RideSearchSession.updateOne(
    { riderId: new Types.ObjectId(riderId) },
    {
      $set: {
        serviceType: body.serviceType,
        dropName: (body.drop.name ?? body.drop.address ?? '').trim().slice(0, 40) || null,
        pickup: { type: 'Point', coordinates: [body.pickup.lng, body.pickup.lat] },
        checkedAt: new Date(),
        nudgedAt: null,
      },
    },
    { upsert: true },
  ).catch(() => undefined);

  return {
    quoteId,
    expiresAt: expiresAt.toISOString(),
    expiresInSec: matching.quoteTtlSec,
    distanceM,
    durationSec,
    route: { polyline: route.polyline, source: route.source },
    fare,
    /** Earlier late-cancel fees that Book adds on top of `fare.totalPaise` (0 = none). */
    cancelDuesPaise,
    shakthiRequested,
    shakti: shakthiRequested, // old app name
    ...(shakthiAvailability ? { shakthiAvailability } : {}),
    currency: 'INR',
  };
}

export async function book(
  app: FastifyInstance,
  riderId: string,
  body: { quoteId: string; idempotencyKey: string; paymentMethod: 'cash' | 'upi'; payAt?: 'pickup' | 'drop'; couponCode?: string },
) {
  const existing = await Ride.findOne({ riderId, idempotencyKey: body.idempotencyKey });
  if (existing) return serializeRide(existing, { includeOtp: true });
  // Maintenance drains: no new bookings (a retry of a booking made before it, above, still gets its ride).
  await assertNotInMaintenance();
  assertPaymentMethodAvailable(body.paymentMethod);

  // Hard guard: nobody books before finishing Basic Details, whatever the app does.
  const profile = await Rider.findById(riderId).select('name gender dob').lean();
  if (!profile || !isCustomerProfileComplete(profile)) {
    throw new AppError('PROFILE_INCOMPLETE', 'Please complete your profile details before booking a ride.', 403);
  }

  const active = await Ride.findOne({ riderId, status: { $in: ACTIVE_RIDER_STATUSES } });
  if (active) throw new AppError('ACTIVE_RIDE_EXISTS', 'You already have an active ride', 409);

  const quote = await RideQuote.findOne({ quoteId: body.quoteId });
  if (!quote || String(quote.riderId) !== riderId) {
    throw new AppError('QUOTE_INVALID', 'Invalid quote', 400);
  }
  if (quote.usedAt) throw new AppError('QUOTE_USED', 'Quote already used', 400);
  // Ops may hide a service or mark it Coming Soon after the quote was issued.
  await assertServiceBookable(quote.serviceType);
  if (quote.expiresAt.getTime() < Date.now()) {
    throw new AppError('QUOTE_EXPIRED', 'Quote expired', 400);
  }
  const expectedSig = signQuote(
    `${quote.quoteId}:${riderId}:${quote.fare?.totalPaise}:${quote.expiresAt.toISOString()}`,
  );
  if (quote.signature !== expectedSig) {
    throw new AppError('QUOTE_INVALID', 'Quote signature mismatch', 400);
  }
  // Zones may have changed since the estimate (quote TTL) — re-check, no Google calls.
  const [pLng, pLat] = quote.pickup?.location?.coordinates ?? [];
  const [dLng, dLat] = quote.drop?.location?.coordinates ?? [];
  if (pLat !== undefined && pLng !== undefined && dLat !== undefined && dLng !== undefined) {
    await assertTripInServiceArea({ lat: pLat, lng: pLng }, { lat: dLat, lng: dLng }, quote.serviceType);
  }

  // Shakthi is re-checked at Book: ops may have switched the city off or blocked the rider since the estimate.
  if (quote.shakthiRequested) await assertShakthiEligible(riderId, String(quote.cityId), quote.serviceType);
  const riderGender = (await Rider.findById(riderId).select('gender').lean())?.gender;

  const offers = await getCustomerOfferConfig();
  // Student offers turned off after the quote was issued (even for older apps): never book at a student price.
  if (!offers.studentOffersEnabled && quote.couponCode) {
    const rule = await CouponRule.findOne({ code: quote.couponCode }).select('kind').lean();
    if (rule?.kind === 'student_first') throw new AppError('QUOTE_INVALID', 'Student offers are paused. Get a new fare estimate.', 400);
  }
  // Admin coupon: validated here (nothing is changed yet), reserved after the quote is claimed.
  let couponPlan: CouponEvaluation | null = null;
  if (body.couponCode?.trim()) {
    // A discount is already in this quote (student / legacy offer): never stack two discounts.
    if (quote.couponCode || (quote.fare?.discountPaise ?? 0) > 0) {
      throw new AppError('COUPON_STACKING_NOT_ALLOWED', 'A discount is already applied to this ride.', 400);
    }
    couponPlan = await evaluateCoupon({
      code: body.couponCode,
      riderId,
      cityId: String(quote.cityId),
      serviceType: quote.serviceType,
      farePaise: quote.fare?.totalPaise ?? 0,
      paymentMethod: body.paymentMethod,
      shakthiRequested: quote.shakthiRequested === true,
    });
  }
  // Legacy (estimate-time) coupon: its per-user / first-ride / milestone / student rules were only checked at estimate.
  // Re-check at Book so two quotes generated up front cannot both be redeemed.
  if (quote.fare?.couponCode && (quote.fare.discountPaise ?? 0) > 0) {
    const flags = await getCustomerFlags();
    if (!flags.coupons) throw new AppError('QUOTE_INVALID', 'This offer is no longer available. Get a new fare estimate.', 400);
    await applyCoupon({
      code: quote.fare.couponCode,
      riderId,
      farePaise: (quote.fare.totalPaise ?? 0) + (quote.fare.discountPaise ?? 0),
      serviceType: quote.serviceType,
      cityId: String(quote.cityId),
      flags,
    });
  }
  let otp: string;
  if (offers.differentRideOtpPerRide) {
    otp = generateRideCode();
  } else {
    otp = await getOrCreateUserRidePin((await Rider.findById(riderId).select('phone ridePin').lean()) ?? { _id: riderId });
  }
  const matching = await getMatchingConfig();
  const dispatchCfg = await getDispatchConfig();
  const searchSec = dispatchCfg.enabled ? dispatchCfg.maxSearchSec : matching.maxSearchTimeSec;

  // Claim the quote atomically: of two parallel Book taps only ONE wins. The loser gets the winner's ride
  // (same idempotency key) or QUOTE_USED. Released again below if anything fails before the search starts.
  const claimed = await RideQuote.findOneAndUpdate(
    { quoteId: body.quoteId, riderId: quote.riderId, $or: [{ usedAt: null }, { usedAt: { $exists: false } }] },
    { $set: { usedAt: new Date() } },
    { returnDocument: 'after' },
  );
  if (!claimed) {
    for (let i = 0; i < 5; i++) {
      const sameTap = await Ride.findOne({ riderId, idempotencyKey: body.idempotencyKey });
      if (sameTap) return serializeRide(sameTap, { includeOtp: true });
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new AppError('QUOTE_USED', 'Quote already used', 400);
  }
  const releaseQuote = () => RideQuote.updateOne({ quoteId: body.quoteId }, { $unset: { usedAt: 1 } }).catch(() => undefined);

  const rideId = new Types.ObjectId();
  if (couponPlan) {
    try {
      await reserveCoupon(couponPlan, { riderId, rideId });
    } catch (err) {
      await releaseQuote();
      throw err;
    }
  }
  const cancelDuesPaise = await billCancelDues(riderId, rideId);
  const fareTotalPaise = (couponPlan ? couponPlan.finalFarePaise : (quote.fare?.totalPaise ?? 0)) + cancelDuesPaise;
  const baseFare = quote.fare as unknown as { toObject?: () => Record<string, unknown> } | undefined;
  const fareSnapshot =
    couponPlan || cancelDuesPaise > 0
      ? {
          ...(baseFare?.toObject?.() ?? (baseFare as Record<string, unknown> | undefined) ?? {}),
          ...(couponPlan ? { discountPaise: couponPlan.discountPaise, couponCode: couponPlan.coupon.code } : {}),
          ...(cancelDuesPaise > 0 ? { cancelDuesPaise } : {}),
          totalPaise: fareTotalPaise,
        }
      : quote.fare;
  let ride;
  try {
  ride = await Ride.create({
    _id: rideId,
    status: 'requested',
    riderId: new Types.ObjectId(riderId),
    cityId: quote.cityId,
    serviceType: quote.serviceType,
    quoteId: quote.quoteId,
    pickup: quote.pickup,
    drop: quote.drop,
    distanceM: quote.distanceM ?? 0,
    durationSec: quote.durationSec ?? 0,
    routePolyline: quote.routePolyline ?? null,
    routeSource: quote.routeSource ?? 'haversine',
    fare: fareSnapshot,
    fareTotalPaise,
    ...(couponPlan
      ? {
          couponId: couponPlan.coupon._id,
          couponCode: couponPlan.coupon.code,
          originalFarePaise: couponPlan.originalFarePaise,
          discountPaise: couponPlan.discountPaise,
          finalFarePaise: couponPlan.finalFarePaise,
        }
      : {}),
    paymentMethod: body.paymentMethod,
    // Parcels: sender pays at pickup (default) or receiver pays at drop.
    payAt: quote.serviceType === 'parcel' ? (body.payAt ?? 'pickup') : null,
    searchStartedAt: new Date(),
    startOtpHash: hashRidePin(riderId, otp),
    startOtpHint: otp,
    searchExpiresAt: new Date(Date.now() + searchSec * 1000),
    shakthiRequested: quote.shakthiRequested === true,
    riderGender: riderGender ?? undefined,
    idempotencyKey: body.idempotencyKey,
    timeline: [
      {
        at: new Date(),
        to: 'requested',
        actor: 'rider',
        actorId: riderId,
      },
    ],
  } as never);
  } catch (err) {
    await releaseQuote();
    await releaseCouponForRide(rideId).catch(() => undefined);
    if (cancelDuesPaise > 0) await releaseCancelDues(riderId, rideId).catch(() => undefined);
    // Same idempotency key raced us to the insert: hand back that ride instead of an error.
    if (isDuplicateKey(err)) {
      const sameTap = await Ride.findOne({ riderId, idempotencyKey: body.idempotencyKey });
      if (sameTap) return serializeRide(sameTap, { includeOtp: true });
      // Not our own retry: the rider already has a live ride (a parallel booking with another key won the race).
      // The quote and coupon were given back above.
      throw activeRideConflict('rider');
    }
    throw err;
  }

  // From here a failure must never leave a ride stuck in `requested` / `searching` (it would block the
  // rider with ACTIVE_RIDE_EXISTS): cancel it, give the quote and coupon back, then report the error.
  try {
    if (quote.fare?.couponCode && quote.fare.discountPaise) {
      const redemption = await LegacyCouponRedemption.create({
        couponCode: quote.fare.couponCode,
        riderId,
        rideId: ride._id,
        discountPaise: quote.fare.discountPaise,
      });
      // Race guard: if parallel bookings slipped past the check above, the one(s) over the per-user limit back out.
      const rule = await CouponRule.findOne({ code: quote.fare.couponCode }).select('perUserLimit').lean();
      const uses = await LegacyCouponRedemption.countDocuments({ couponCode: quote.fare.couponCode, riderId });
      if (uses > (rule?.perUserLimit ?? 1)) {
        await LegacyCouponRedemption.deleteOne({ _id: redemption._id });
        throw new AppError('COUPON_INVALID', 'Coupon already used', 400);
      }
    }

    await transition(String(ride._id), 'requested', 'searching', {}, 'system');

    if (dispatchCfg.enabled) {
      await runBatchOffer(app, String(ride._id));
    } else {
      await offerBatchLegacy(app, String(ride._id));
    }
  } catch (err) {
    await abandonBooking(app, ride._id, quote.quoteId).catch(() => undefined);
    throw err;
  }

  // First ride requested = the rider is no longer a first-time user (idempotent; referral codes close here).
  // `lastRideAt` drives the win-back nudge.
  await Rider.updateOne(
    { _id: riderId },
    { $set: { onboardingCompleted: true }, $max: { lastRideAt: ride.createdAt } },
  ).catch(() => undefined);

  const fresh = await Ride.findById(ride._id);
  return serializeRide(fresh!, { includeOtp: true });
}

/** Removes the coupon discount from a ride that is still being searched (the coupon could not be re-reserved). */
async function stripRideDiscount(rideId: string) {
  const r = await Ride.findById(rideId).select('discountPaise');
  const d = r?.discountPaise ?? 0;
  if (!r || d <= 0) return;
  await Ride.updateOne(
    { _id: rideId, discountPaise: d },
    {
      $inc: { fareTotalPaise: d, 'fare.totalPaise': d },
      $set: { discountPaise: 0, 'fare.discountPaise': 0, finalFarePaise: null },
      $unset: { couponId: 1, couponCode: 1, 'fare.couponCode': 1 },
    },
  );
}

function isDuplicateKey(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { code?: number }).code === 11000;
}

/** The unique "one live ride" index fired: say which side is already busy. */
function activeRideConflict(who: 'pilot' | 'rider') {
  return who === 'pilot'
    ? new AppError('PILOT_BUSY', 'You already have an active ride', 409)
    : new AppError('ACTIVE_RIDE_EXISTS', 'You already have an active ride', 409);
}

/** Roads are longer than the straight line. */
const ROAD_FACTOR = 1.3;
/** Average speed on the way to a pickup, city traffic included (about 29 km/h). */
const PICKUP_SPEED_MPS = 8;

/** Rough time for the pilot to reach the pickup. Null when the server has no position of the pilot. */
function pickupEtaSec(from: { lat: number; lng: number } | undefined, pickup: number[] | null | undefined): number | null {
  const [lng, lat] = pickup ?? [];
  if (!from || lat === undefined || lng === undefined) return null;
  return Math.round((haversineM(from, { lat, lng }) * ROAD_FACTOR) / PICKUP_SPEED_MPS);
}

/** Why an accept found the ride no longer open: another pilot has it, or it ended (cancelled / no pilot found). */
function acceptLost(ride: { status?: string | null; pilotId?: unknown } | null) {
  return ride?.pilotId && ACTIVE_PILOT_STATUSES.includes(ride.status as RideStatus)
    ? new AppError('RIDE_TAKEN', 'Another pilot accepted', 409)
    : new AppError('RIDE_STATE_INVALID', 'Ride not open for accept', 409);
}

/** Undo a booking that failed after the ride row was created: cancel it, free the quote and the coupon. */
async function abandonBooking(app: FastifyInstance, rideId: Types.ObjectId, quoteId: string) {
  const now = new Date();
  const cancelled = await Ride.findOneAndUpdate(
    { _id: rideId, status: { $in: ['requested', 'searching'] } },
    {
      $set: { status: 'cancelled_by_system', cancelReasonCode: 'booking_failed', currentBatchPilotIds: [], acceptDeadlineAt: null },
      $push: { timeline: { at: now, to: 'cancelled_by_system', actor: 'system', note: 'booking_failed' } },
    },
  );
  if (!cancelled) return; // a pilot already took it: the ride is legitimate, leave everything as is
  await RideQuote.updateOne({ quoteId }, { $unset: { usedAt: 1 } });
  await LegacyCouponRedemption.deleteMany({ rideId });
  await releaseCouponForRide(rideId).catch(() => undefined);
  await releaseOfferOnCancel(app, String(rideId));
}

/** How long after "no pilot found" the old fare may be used to search again. Later the rider needs a new estimate. */
const REOPEN_WINDOW_MS = 10 * 60_000;

/** Re-opening a search books the ride again at its old fare: same checks as a new booking, and only while the fare is recent. */
async function assertCanReopenSearch(ride: RideDoc) {
  const endedAt = [...ride.timeline].reverse().find((t) => t.to === 'no_pilot_found')?.at ?? ride.searchExpiresAt ?? ride.updatedAt;
  if (!endedAt || Date.now() - new Date(endedAt).getTime() > REOPEN_WINDOW_MS) {
    throw new AppError('QUOTE_EXPIRED', 'This fare is too old. Go back and book again to see the current fare.', 400);
  }
  await assertServiceBookable(ride.serviceType);
  const [pLng, pLat] = ride.pickup?.location?.coordinates ?? [];
  const [dLng, dLat] = ride.drop?.location?.coordinates ?? [];
  if (pLat !== undefined && pLng !== undefined && dLat !== undefined && dLng !== undefined) {
    await assertTripInServiceArea({ lat: pLat, lng: pLng }, { lat: dLat, lng: dLng }, ride.serviceType);
  }
}

/**
 * The rider raises the fare while we are finding a pilot, or after "no pilots nearby". The extra goes to
 * the pilot untouched (settlement keeps it out of the commission base) and the search starts again.
 *
 * `boostPaise` is the TOTAL boost wanted, not an increment, so a double tap or a retry can never
 * charge twice. Limits (step, cap, on/off) come from the admin dispatch config.
 */
export async function boostRide(app: FastifyInstance, riderId: string, rideId: string, boostPaise: number) {
  const cfg = await getDispatchConfig();
  const ride = await Ride.findOne({ _id: rideId, riderId });
  if (!ride) throw new AppError('NOT_FOUND', 'Ride not found', 404);
  if (ride.status !== 'searching' && ride.status !== 'no_pilot_found') {
    throw new AppError('RIDE_STATE_INVALID', 'The fare can only be raised while we are finding a pilot', 409);
  }
  // Same gate as booking: a rider blocked from Shakthi since then cannot raise the fare back into the pool.
  if (ride.shakthiRequested) await assertShakthiEligible(riderId, String(ride.cityId), ride.serviceType ?? '');
  if (cfg.boostMaxPaise <= 0) throw new AppError('BOOST_DISABLED', 'Raising the fare is not available right now', 400);
  // Re-opening a "no pilot found" ride must not put the rider in two live rides (they may have booked again since).
  if (ride.status === 'no_pilot_found') {
    const other = await Ride.exists({ riderId, _id: { $ne: ride._id }, status: { $in: ACTIVE_RIDER_STATUSES } });
    if (other) throw new AppError('ACTIVE_RIDE_EXISTS', 'You already have an active ride', 409);
  }

  const current = ride.boostPaise ?? 0;
  if (boostPaise === current) return serializeRide(ride, { includeOtp: true }); // same request again: no-op
  // Maintenance: no new offers go out, so a higher fare (or re-opening a search) would buy nothing.
  await assertNotInMaintenance();
  if (boostPaise < current) throw new AppError('BOOST_INVALID', 'The extra can only go up', 400);
  if (boostPaise > cfg.boostMaxPaise) {
    throw new AppError('BOOST_INVALID', `You can add at most ₹${cfg.boostMaxPaise / 100}`, 400);
  }
  if (boostPaise % cfg.boostStepPaise !== 0) {
    throw new AppError('BOOST_INVALID', `Add in steps of ₹${cfg.boostStepPaise / 100}`, 400);
  }
  if (ride.status === 'no_pilot_found') await assertCanReopenSearch(ride);

  const baseTotal = (ride.fareTotalPaise ?? 0) - current;
  const newTotal = baseTotal + boostPaise;
  const reopened = ride.status === 'no_pilot_found';
  // Guarded on status + current total, so two quick requests cannot both apply.
  const updated = await Ride.findOneAndUpdate(
    { _id: rideId, riderId, status: ride.status, fareTotalPaise: ride.fareTotalPaise },
    { $set: { boostPaise, fareTotalPaise: newTotal, 'fare.boostPaise': boostPaise, 'fare.totalPaise': newTotal } },
    { new: true },
  );
  if (!updated) throw new AppError('RIDE_STATE_INVALID', 'The ride just changed, please try again', 409);

  if (reopened && (ride.discountPaise ?? 0) > 0) {
    // The coupon use was given back at "no pilot found". Take it again; if that is no longer possible
    // (exhausted / paused / expired) the ride goes back to the full price instead of an unfunded discount.
    const kept = await reacquireCouponForRide(rideId).catch(() => false);
    if (!kept) await stripRideDiscount(rideId);
  }
  if (reopened) await syncCancelDues(rideId);
  if (reopened) {
    const matching = await getMatchingConfig();
    const searchSec = cfg.enabled ? cfg.maxSearchSec : matching.maxSearchTimeSec;
    await transition(
      rideId,
      'no_pilot_found',
      'searching',
      {
        searchStartedAt: new Date(),
        searchExpiresAt: new Date(Date.now() + searchSec * 1000),
        offeredPilotIds: [], // pilots who timed out may take it now that it pays more
      },
      'rider',
      riderId,
    );
    if (cfg.enabled) {
      await runBatchOffer(app, rideId);
    } else {
      await offerBatchLegacy(app, rideId);
    }
  }
  // A search already running picks the new fare up with its next batch of offers.

  emitToRider(app, riderId, 'ride:updated', { rideId });
  const fresh = await Ride.findById(rideId);
  return serializeRide(fresh!, { includeOtp: true });
}

/** Rollback path when dispatch.enabled=false — Mongo $geoNear batch offer. */
async function offerBatchLegacy(app: FastifyInstance, rideId: string) {
  const ride = await Ride.findById(rideId);
  if (!ride || ride.status !== 'searching') return;
  // Maintenance: never send a new batch; the search ends as "no pilot found" (same as the batch dispatcher).
  // Same for a Shakthi ride whose rider is no longer eligible.
  if (
    (ride.searchExpiresAt && ride.searchExpiresAt.getTime() < Date.now()) ||
    (await getMaintenanceState()).enabled ||
    !(await shakthiSearchAllowed(ride))
  ) {
    await transition(rideId, 'searching', 'no_pilot_found', {}, 'system');
    emitToRider(app, String(ride.riderId), 'ride:updated', { rideId });
    return;
  }

  const matching = await getMatchingConfig();
  const coords = ride.pickup?.location?.coordinates ?? [79.5941, 17.9689];
  const lng = coords[0] ?? 79.5941;
  const lat = coords[1] ?? 17.9689;
  const blocked = (await blockedPilotIds(ride.riderId)).map((id) => new Types.ObjectId(id));
  const exclude = [...(ride.offeredPilotIds ?? []), ...(ride.skippedPilotIds ?? []), ...blocked];
  const candidates = await findCandidatePilots({
    lng,
    lat,
    serviceType: ride.serviceType ?? 'bike',
    excludeIds: exclude,
    shakthiRequested: ride.shakthiRequested === true,
    riderIsFemale: ride.riderGender === 'female',
    limit: matching.batchSize,
    radiusM: matching.searchRadiusM,
  });

  if (!candidates.length) {
    const attempt = (ride.matchingAttempt ?? 0) + 1;
    if (attempt > matching.retries) {
      await transition(rideId, 'searching', 'no_pilot_found', { matchingAttempt: attempt }, 'system');
      emitToRider(app, String(ride.riderId), 'ride:updated', { rideId });
      return;
    }
    await Ride.updateOne({ _id: rideId }, { $set: { matchingAttempt: attempt } });
    scheduleDispatch(app, 3000, () => offerBatchLegacy(app, rideId));
    return;
  }

  const ids = candidates.map((c) => c._id);
  const deadline = new Date(Date.now() + matching.acceptTimeoutSec * 1000);
  await Ride.updateOne(
    { _id: rideId },
    {
      $addToSet: { offeredPilotIds: { $each: ids } },
      $set: { acceptDeadlineAt: deadline, currentBatchPilotIds: ids },
      $inc: { matchingAttempt: 1 },
    },
  );

  const payload = {
    rideId,
    serviceType: ride.serviceType,
    pickup: ride.pickup,
    drop: ride.drop,
    distanceM: ride.distanceM,
    fareTotalPaise: ride.fareTotalPaise,
    acceptTimeoutSec: matching.acceptTimeoutSec,
    acceptDeadlineAt: deadline.toISOString(),
    expiresAt: deadline.toISOString(),
  };

  for (const p of candidates) {
    emitToPilot(app, String(p._id), 'ride:offer', payload);
  }
  void import('../push/devices.js').then((m) =>
    m.pushRideOffer(
      candidates.map((p) => String(p._id)),
      rideId,
    ),
  );

  scheduleDispatch(app, matching.acceptTimeoutSec * 1000 + 200, () => onOfferTimeoutLegacy(app, rideId));
}

async function onOfferTimeoutLegacy(app: FastifyInstance, rideId: string) {
  const ride = await Ride.findById(rideId);
  if (!ride || ride.status !== 'searching') return;
  await offerBatchLegacy(app, rideId);
}

export async function accept(
  app: FastifyInstance,
  pilotId: string,
  rideId: string,
  idempotencyKey: string,
) {
  const already = await Ride.findOne({
    _id: rideId,
    pilotId,
    status: { $in: ACTIVE_PILOT_STATUSES },
  });
  if (already) return serializeRide(already, { viewer: 'pilot' });

  const busy = await Ride.findOne({ pilotId, status: { $in: ACTIVE_PILOT_STATUSES } });
  if (busy) throw new AppError('PILOT_BUSY', 'You already have an active ride', 409);
  // Unpaid platform dues above the cap (cash + disputed): no new rides until paid.
  await (await import('../ledger/service.js')).assertDuesWithinCap(pilotId);

  const ride = await Ride.findById(rideId);
  if (!ride || ride.status !== 'searching') throw acceptLost(ride);

  // Self-ride guard: the same phone as rider and pilot is how promos and trip bonuses get farmed.
  if ((await getDispatchConfig()).blockSelfRides) {
    const [riderDoc, pilotDoc] = await Promise.all([
      Rider.findById(ride.riderId).select('phone').lean(),
      Pilot.findById(pilotId).select('phone').lean(),
    ]);
    const riderPhone = normalizePhone(riderDoc?.phone);
    if (riderPhone && riderPhone === normalizePhone(pilotDoc?.phone)) {
      await recordFlag({
        type: 'SELF_RIDE_BLOCKED',
        riderId: ride.riderId,
        pilotId,
        rideId,
        details: { phone: maskPhone(riderPhone) },
        dedupeKey: `self_ride:${rideId}:${pilotId}`,
      });
      // Stop offering this ride to that pilot; every other pilot keeps it.
      await Ride.updateOne({ _id: rideId, status: 'searching' }, { $addToSet: { skippedPilotIds: new Types.ObjectId(pilotId) } });
      throw new AppError('SELF_RIDE_NOT_ALLOWED', 'You cannot accept a ride booked from your own number.', 403);
    }
  }

  // Read AFTER the ride above: an offer that opened while the pilot was going offline is then always seen as offline.
  if (!(await Pilot.exists({ _id: pilotId, online: true }))) {
    throw new AppError('PILOT_OFFLINE', 'You are offline. Go online to accept rides.', 409);
  }

  // Only a pilot in the offer that is open NOW (not one who was offered earlier, skipped or cancelled), and
  // only before its deadline. A missing deadline never counts as "still open".
  const me = new Types.ObjectId(pilotId);
  const from = locationStore.get(pilotId);
  if (!(ride.currentBatchPilotIds ?? []).some((id) => String(id) === pilotId) ||
      (ride.skippedPilotIds ?? []).some((id) => String(id) === pilotId)) {
    throw new AppError('OFFER_NOT_FOR_YOU', 'This ride is no longer offered to you', 409);
  }
  if (!ride.acceptDeadlineAt || ride.acceptDeadlineAt.getTime() <= Date.now()) {
    throw new AppError('OFFER_EXPIRED', 'This offer has expired', 409);
  }
  let updated;
  try {
    // One atomic write takes the ride straight to pilot_arriving (timeline still records pilot_assigned first):
    // a separate pilot_assigned → pilot_arriving step left a window where a rider cancel could win in between.
    const at = new Date();
    updated = await Ride.findOneAndUpdate(
      {
        _id: rideId,
        status: 'searching',
        currentBatchPilotIds: me,
        skippedPilotIds: { $ne: me },
        acceptDeadlineAt: { $gt: new Date() },
      },
      {
        $set: {
          status: 'pilot_arriving',
          pilotId,
          acceptDeadlineAt: null,
          currentBatchPilotIds: [],
          acceptPilotLocation: from ? point(from.lng, from.lat) : null,
          pickupEtaSec: pickupEtaSec(from, ride.pickup?.location?.coordinates),
        },
        $push: {
          timeline: {
            $each: [
              { at, from: 'searching', to: 'pilot_assigned', actor: 'pilot', actorId: pilotId },
              { at, from: 'pilot_assigned', to: 'pilot_arriving', actor: 'system' },
            ],
          },
        },
      },
      { returnDocument: 'after' },
    );
  } catch (err) {
    // The unique "one live ride per pilot" index: this pilot already holds another ride (two accepts raced).
    if (isDuplicateKey(err)) throw activeRideConflict('pilot');
    throw err;
  }
  if (!updated) throw acceptLost(await Ride.findById(rideId).select('status pilotId').lean());
  invalidateActiveTrip(pilotId);
  dispatchStats.recordMatch(Date.now() - new Date(updated.searchStartedAt ?? updated.createdAt ?? Date.now()).getTime());

  await Pilot.updateOne({ _id: pilotId }, { $set: { idle: false } });
  markPilotOnRide(pilotId, rideId);
  markDirty(pilotId);

  // The rider may have cancelled right after our write, and that cancel may already have freed this pilot
  // (before the lines above marked them busy). Re-check now that the pilot is marked: if the ride is no longer
  // ours, undo the marking and tell no one it was assigned. Any cancel after this check frees the pilot itself.
  const stillMine = await Ride.exists({ _id: rideId, pilotId, status: { $in: ACTIVE_PILOT_STATUSES } });
  if (!stillMine) {
    if (!(await Ride.exists({ pilotId, status: { $in: ACTIVE_PILOT_STATUSES } }))) {
      await Pilot.updateOne({ _id: pilotId, online: true }, { $set: { idle: true } });
      markPilotIdle(pilotId);
      markDirty(pilotId);
    }
    invalidateActiveTrip(pilotId);
    throw new AppError('RIDE_STATE_INVALID', 'The rider cancelled this ride', 409);
  }
  // Going offline at the same moment lost to this accept: a pilot on a trip is online (never one suspended or paused).
  const restored = await Pilot.updateOne(
    { _id: pilotId, online: { $ne: true }, status: 'active', safetyPaused: { $ne: true } },
    { $set: { online: true } },
  );
  if (restored.modifiedCount) {
    invalidatePilotProfile(pilotId);
    setLiveOnline(pilotId, true);
  }

  emitToRider(app, String(updated.riderId), 'ride:assigned', { rideId });
  emitToRider(app, String(updated.riderId), 'ride:updated', { rideId });
  emitToPilot(app, pilotId, 'ride:updated', { rideId });
  void (async () => {
    const pilot = await Pilot.findById(pilotId).select('name vehicleType vehicleNumber').lean();
    await notifyEvent('RIDE_ASSIGNED', String(updated.riderId), {
      rideId,
      pilotName: pilot?.name,
      vehicleModel: pilot?.vehicleType ? pilot.vehicleType.charAt(0).toUpperCase() + pilot.vehicleType.slice(1) : undefined,
      plate: pilot?.vehicleNumber,
      eta: updated.pickupEtaSec ? Math.max(1, Math.round(updated.pickupEtaSec / 60)) : undefined,
      otp: updated.startOtpHint ?? undefined,
    });
  })();
  releaseOtherOffers(
    app,
    rideId,
    pilotId,
    (updated.offeredPilotIds ?? []).map(String),
  );

  void idempotencyKey;
  const fresh = await Ride.findById(rideId);
  return serializeRide(fresh!, { viewer: 'pilot' });
}

export async function skip(app: FastifyInstance, pilotId: string, rideId: string) {
  const me = new Types.ObjectId(pilotId);
  // Atomic: only a pilot in the open offer can skip it, and skipping takes them out of that offer.
  const updated = await Ride.findOneAndUpdate(
    { _id: rideId, status: 'searching', currentBatchPilotIds: me },
    { $addToSet: { skippedPilotIds: me }, $pull: { currentBatchPilotIds: me } },
    { returnDocument: 'after' },
  );
  if (!updated) {
    const ride = await Ride.findById(rideId).select('status skippedPilotIds').lean();
    // A repeated tap on a ride this pilot already skipped is fine (idempotent).
    if (ride?.status === 'searching' && (ride.skippedPilotIds ?? []).some((id) => String(id) === pilotId)) return { ok: true };
    throw new AppError('OFFER_NOT_FOR_YOU', 'This offer is no longer yours to skip', 409);
  }
  // Release the pilot's offer lock so they can get the next ride straight away.
  if (locationStore.releaseOffer(pilotId, rideId)) markDirty(pilotId);
  emitToPilot(app, pilotId, 'ride:offer_cleared', { rideId });
  return { ok: true };
}

/** Straight-line speed from the accept position to the pickup that no pilot really averages (about 80 km/h). */
const ARRIVAL_MAX_SPEED_MPS = 22;

/**
 * Pilot taps "Arrived". Anti-fake-trip: the position used for the pickup geofence is the pilot's SERVER-TRACKED
 * location (live store, then the ride's last validated ping), never coordinates from the request body. It must be
 * fresher than dispatch config `arrivalLocationMaxAgeSec`, otherwise PILOT_LOCATION_STALE. Body lat/lng are accepted
 * only so older apps keep working; they are ignored.
 */
export async function arrived(
  app: FastifyInstance,
  pilotId: string,
  rideId: string,
  _ignoredClientHint?: { lat: number; lng: number },
) {
  const ride = await Ride.findOne({ _id: rideId, pilotId });
  if (!ride) throw new AppError('NOT_FOUND', 'Ride not found', 404);
  // Double tap / retry: already arrived, so answer with the stored state. arrivedAt never moves.
  if (ride.status === 'pilot_arrived') return serializeRide(ride, { viewer: 'pilot' });
  if (ride.status !== 'pilot_assigned' && ride.status !== 'pilot_arriving') {
    throw new AppError('RIDE_STATE_INVALID', `Expected pilot_assigned|pilot_arriving, got ${ride.status}`, 409);
  }

  // Where is the pilot? Only server-tracked positions count (in-memory live store, then the ride's last ping).
  const maxAgeMs = (await getDispatchConfig()).arrivalLocationMaxAgeSec * 1000;
  let where: { lat: number; lng: number } | null = null;
  const live = locationStore.get(pilotId);
  if (live && Date.now() - live.updatedAt <= maxAgeMs) where = { lat: live.lat, lng: live.lng };
  const lastCoords = ride.lastPilotLocation?.coordinates;
  if (!where && lastCoords && lastCoords.length === 2 && ride.lastPilotLocationAt) {
    if (Date.now() - new Date(ride.lastPilotLocationAt).getTime() <= maxAgeMs) {
      where = { lat: Number(lastCoords[1]), lng: Number(lastCoords[0]) };
    }
  }
  if (!where) {
    throw new AppError(
      'PILOT_LOCATION_STALE',
      'We could not get a fresh location for you. Make sure location is on, wait a few seconds and try again.',
      400,
    );
  }
  const pickupCoords = ride.pickup?.location?.coordinates ?? [];
  const distM = haversineM(where, { lat: Number(pickupCoords[1]), lng: Number(pickupCoords[0]) });
  if (distM > env().PICKUP_ARRIVAL_GEOFENCE_METERS) {
    throw new AppError('PILOT_TOO_FAR_FROM_PICKUP', 'Move closer to the pickup point to mark arrived', 400);
  }
  // Second check: could they have driven here since accepting? The per-ping speed limit alone lets a pilot go quiet for a
  // minute and "appear" 3 km away; paid waiting must not start on that.
  const startCoords = ride.acceptPilotLocation?.coordinates;
  const acceptedAt = assignedAt(ride);
  if (startCoords?.length === 2 && acceptedAt) {
    const neededM =
      haversineM({ lat: Number(startCoords[1]), lng: Number(startCoords[0]) }, { lat: Number(pickupCoords[1]), lng: Number(pickupCoords[0]) }) -
      env().PICKUP_ARRIVAL_GEOFENCE_METERS;
    if (neededM > ((Date.now() - acceptedAt.getTime()) / 1000) * ARRIVAL_MAX_SPEED_MPS) {
      app.log.warn({ rideId, pilotId, neededM: Math.round(neededM) }, 'arrived refused: faster than possible since accepting');
      throw new AppError('PILOT_TOO_FAR_FROM_PICKUP', 'Move closer to the pickup point to mark arrived', 400);
    }
  }

  // Snapshot the waiting terms now, so a later fare rule edit cannot change this ride.
  const rule = ride.cityId
    ? await FareRule.findOne({ cityId: ride.cityId, serviceType: ride.serviceType })
        .select('waitingPerMinutePaise freeWaitSeconds maxWaitingPaise')
        .lean()
    : null;
  const arrivedAt = new Date();
  let updated;
  try {
    updated = await transition(
      rideId,
      ['pilot_assigned', 'pilot_arriving'],
      'pilot_arrived',
      {
        arrivedAt,
        freeWaitSeconds: rule?.freeWaitSeconds ?? WAITING_DEFAULTS.freeWaitSeconds,
        waitingPerMinutePaise: rule?.waitingPerMinutePaise ?? WAITING_DEFAULTS.waitingPerMinutePaise,
        maxWaitingPaise: rule?.maxWaitingPaise ?? WAITING_DEFAULTS.maxWaitingPaise,
      },
      'pilot',
      pilotId,
    );
  } catch (e) {
    // A parallel tap won the race: the ride is arrived with the winner's arrivedAt.
    if (e instanceof AppError && e.code === 'RIDE_STATE_INVALID') {
      const now = await Ride.findOne({ _id: rideId, pilotId });
      if (now?.status === 'pilot_arrived') return serializeRide(now, { viewer: 'pilot' });
    }
    throw e;
  }
  emitToRider(app, String(updated.riderId), 'ride:updated', { rideId });
  void notifyEvent('RIDE_ARRIVED', String(updated.riderId), { rideId, otp: updated.startOtpHint ?? undefined });
  return serializeRide(updated, { viewer: 'pilot' });
}

export async function start(
  app: FastifyInstance,
  pilotId: string,
  rideId: string,
  otp: string,
  cashCollected?: boolean,
) {
  const ride = await Ride.findOne({ _id: rideId, pilotId });
  if (!ride) throw new AppError('NOT_FOUND', 'Ride not found', 404);
  // Reserve one of the MAX_START_PIN_ATTEMPTS guesses atomically BEFORE comparing, so parallel requests cannot
  // out-guess the cap. A correct PIN gives the guess back.
  const reserved = await Ride.findOneAndUpdate(
    // Rides booked before this field existed have no counter yet: treat missing as 0 ($lt never matches a missing field).
    { _id: rideId, pilotId, $or: [{ startOtpAttempts: { $exists: false } }, { startOtpAttempts: { $lt: MAX_START_PIN_ATTEMPTS } }] },
    { $inc: { startOtpAttempts: 1 } },
    { new: true },
  ).select('startOtpAttempts');
  if (!reserved) {
    throw new AppError(
      'PIN_ATTEMPTS_EXCEEDED',
      'Too many wrong PIN attempts for this ride. Ask the rider to refresh their PIN in the app, or cancel the ride.',
      429,
    );
  }
  if (!verifyRidePin(String(ride.riderId), otp, ride.startOtpHash)) {
    throw new AppError('OTP_INVALID', 'Invalid ride OTP', 400, {
      attemptsLeft: Math.max(0, MAX_START_PIN_ATTEMPTS - (reserved.startOtpAttempts ?? 0)),
    });
  }
  await Ride.updateOne({ _id: rideId, pilotId }, { $inc: { startOtpAttempts: -1 } });
  // Parcel paid by the sender at pickup: the pilot must confirm the cash before starting.
  const payNow = ride.payAt === 'pickup' && ride.paymentMethod === 'cash';
  if (payNow && cashCollected !== true) {
    throw new AppError('CASH_FIRST', 'Collect the parcel fare from the sender before starting', 400);
  }
  const startedAt = new Date();
  // Pickup waiting: arrived -> started, less the free grace, capped, from the terms snapshotted at arrival.
  // Added after the trip fare is final (not surged, not discounted). A parcel already paid at pickup is not charged:
  // nobody would collect the extra cash.
  const waiting = computeWaitingCharge({
    arrivedAt: ride.arrivedAt,
    startedAt,
    freeWaitSeconds: ride.freeWaitSeconds ?? WAITING_DEFAULTS.freeWaitSeconds,
    waitingPerMinutePaise: ride.waitingPerMinutePaise ?? WAITING_DEFAULTS.waitingPerMinutePaise,
    maxWaitingPaise: ride.maxWaitingPaise ?? WAITING_DEFAULTS.maxWaitingPaise,
  });
  const waitingPaise = payNow ? 0 : waiting.waitingPaise;
  // The $inc rides in the same atomic update as the pilot_arrived -> in_progress flip, so a retried start can never add twice.
  const updated = await transition(
    rideId,
    'pilot_arrived',
    'in_progress',
    {
      startOtpHint: null,
      startedAt,
      ...(ride.arrivedAt ? { waitingSeconds: waiting.elapsedSec, 'fare.waitingPaise': waitingPaise } : {}),
      ...(payNow ? { paymentStatus: 'paid', cashCollectedAt: new Date() } : {}),
    },
    'pilot',
    pilotId,
    waitingPaise > 0 ? { fareTotalPaise: waitingPaise, 'fare.totalPaise': waitingPaise } : undefined,
  );
  emitToRider(app, String(updated.riderId), 'ride:updated', { rideId });
  void notifyEvent(updated.serviceType === 'parcel' ? 'PARCEL_PICKED_UP' : 'RIDE_STARTED', String(updated.riderId), {
    rideId,
    dropName: updated.drop?.name,
    dropTime: updated.durationSec
      ? new Date(Date.now() + updated.durationSec * 1000).toLocaleTimeString('en-IN', {
          hour: 'numeric',
          minute: '2-digit',
          timeZone: 'Asia/Kolkata',
        })
      : undefined,
  });
  return serializeRide(updated, { viewer: 'pilot' });
}

/** Nobody averages more than this (about 80 km/h) over a whole city trip. */
const TRIP_MAX_AVG_SPEED_MPS = 22;
/** Tracked distance must reach this share of the quoted one. Low enough for shortcuts and riders who get off early. */
const TRIP_MIN_DISTANCE_SHARE = 0.4;

/**
 * Fake-trip sanity at completion. Returns the reasons a trip looks fake (empty = fine):
 * `too_short_duration` (finished faster than `minTripDurationSec`) and `no_movement` (the pilot never got
 * `minTripMovementM` away from the pickup per live location / breadcrumbs): fixed minimums, admin config.
 * `faster_than_possible` and `shorter_than_quoted` compare the trip with its OWN quote, so a 61 s / 120 m trip cannot
 * collect the coupon money of a 10 km one. Each is off when its admin minimum is 0.
 */
async function tripIntegrityReasons(
  ride: InstanceType<typeof Ride>,
  actuals: { actualDistanceMeters: number; actualDurationSec: number; actualDistanceSource: string },
  live: { lat: number; lng: number } | undefined,
): Promise<string[]> {
  const cfg = await getDispatchConfig();
  const reasons: string[] = [];
  if (cfg.minTripDurationSec > 0 && actuals.actualDurationSec < cfg.minTripDurationSec) reasons.push('too_short_duration');
  const quotedM = ride.distanceM ?? 0;
  if (cfg.minTripDurationSec > 0 && actuals.actualDurationSec < quotedM / TRIP_MAX_AVG_SPEED_MPS) reasons.push('faster_than_possible');
  if (cfg.minTripMovementM > 0) {
    const pc = ride.pickup?.location?.coordinates ?? [];
    const pickup = { lat: Number(pc[1]), lng: Number(pc[0]) };
    const pts: Array<{ lat: number; lng: number }> = [];
    for (const c of (ride.breadcrumbs as number[][] | undefined) ?? []) {
      if (c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1])) pts.push({ lng: c[0]!, lat: c[1]! });
    }
    if (live) pts.push({ lat: live.lat, lng: live.lng });
    const lc = ride.lastPilotLocation?.coordinates;
    if (lc && lc.length === 2) pts.push({ lat: Number(lc[1]), lng: Number(lc[0]) });
    let moved = 0;
    if (Number.isFinite(pickup.lat) && Number.isFinite(pickup.lng)) {
      for (const p of pts) moved = Math.max(moved, haversineM(pickup, p));
    }
    if (actuals.actualDistanceSource === 'breadcrumbs') moved = Math.max(moved, actuals.actualDistanceMeters);
    if (moved < cfg.minTripMovementM) reasons.push('no_movement');
    if (moved < quotedM * TRIP_MIN_DISTANCE_SHARE) reasons.push('shorter_than_quoted');
  }
  return reasons;
}

export async function complete(
  app: FastifyInstance,
  pilotId: string,
  rideId: string,
  collectedCash: boolean,
  notCollectedReason?: 'receiver_refused' | 'rider_refused' | 'other',
) {
  const ride = await Ride.findOne({ _id: rideId, pilotId }).select('+breadcrumbs');
  if (!ride) throw new AppError('NOT_FOUND', 'Ride not found', 404);
  // Retry after a dropped connection: the trip is already completed, but the earlier call may have stopped
  // before the payment step or the settlement. Finish whatever is missing and answer 200, never 409.
  if (ride.status === 'completed' || ride.status === 'paid') {
    return finishCompletion(rideId, pilotId);
  }
  const alreadyPaid = ride.paymentStatus === 'paid'; // parcel paid at pickup
  const paid = alreadyPaid || (collectedCash && ride.paymentMethod === 'cash');
  const cashMissing = !paid && ride.paymentMethod === 'cash';
  // What was actually driven, next to the quote (the quoted fare / distance / duration are never touched).
  const endedAt = new Date();
  const live = locationStore.get(pilotId);
  const startedAt =
    ride.startedAt ?? (ride.timeline ?? []).find((t) => t.to === 'in_progress')?.at ?? null;
  const actuals = summarizeTrip({
    breadcrumbs: ride.breadcrumbs as number[][] | undefined,
    finalPoint: live ? { lat: live.lat, lng: live.lng } : null,
    startedAt: startedAt ? new Date(startedAt) : null,
    endedAt,
    quotedDistanceM: ride.distanceM ?? 0,
  });
  // A trip that looks fake still completes for the rider's sake, but earns no rewards (see tripIntegrityReasons).
  const integrity = await tripIntegrityReasons(ride, actuals, live ? { lat: live.lat, lng: live.lng } : undefined);
  let updated;
  try {
    updated = await transition(
    rideId,
    'in_progress',
    'completed',
    {
      completedAt: endedAt,
      ...actuals,
      ...(integrity.length ? { suspiciousTrip: true, suspiciousReasons: integrity } : {}),
      paymentStatus: paid ? 'paid' : 'unpaid',
      ...(paid && !alreadyPaid ? { cashCollectedAt: new Date() } : {}),
      // Ops follow up with the sender / rider (admin -> Rides -> Payment not collected).
      ...(cashMissing
        ? {
            paymentIssue: {
              code: notCollectedReason ?? (ride.payAt === 'drop' ? 'receiver_refused' : 'other'),
              at: new Date(),
            },
          }
        : {}),
    },
    'pilot',
    pilotId,
  );
  } catch (e) {
    // A parallel complete() (double tap, retry) won the race: the ride is done, so finish what is left and answer 200.
    if (e instanceof AppError && e.code === 'RIDE_STATE_INVALID') {
      const now = await Ride.findOne({ _id: rideId, pilotId }).select('status').lean();
      if (now && (now.status === 'completed' || now.status === 'paid')) return finishCompletion(rideId, pilotId);
    }
    throw e;
  }
  // Only the call that won the transition gets here (a retry returns above), so each of these is recorded once.
  if (integrity.length) {
    await recordFlag({
      type: 'SUSPICIOUS_TRIP',
      riderId: updated.riderId,
      pilotId,
      rideId,
      details: { reasons: integrity, actualDistanceM: actuals.actualDistanceMeters, actualDurationSec: actuals.actualDurationSec },
      dedupeKey: `suspicious_trip:${rideId}`,
    });
  }
  if (cashMissing) {
    // Never silently skipped: the commission is held as disputed dues at settlement; ops sees a count per pilot.
    await Pilot.updateOne({ _id: pilotId }, { $inc: { cashNotCollectedCount: 1 } });
    await recordFlag({
      type: 'CASH_NOT_COLLECTED',
      riderId: updated.riderId,
      pilotId,
      rideId,
      details: { reason: notCollectedReason ?? null, fareTotalPaise: updated.fareTotalPaise ?? 0 },
      dedupeKey: `cash_not_collected:${rideId}`,
    });
  }
  const fresh = await finishCompletion(rideId, pilotId);
  emitToRider(app, String(updated.riderId), 'ride:updated', { rideId });
  void (async () => {
    const pilot = await Pilot.findById(pilotId).select('name').lean();
    await notifyEvent(updated.serviceType === 'parcel' ? 'PARCEL_DELIVERED' : 'RIDE_COMPLETED', String(updated.riderId), {
      rideId,
      fare: Math.round((updated.fareTotalPaise ?? 0) / 100),
      pilotName: pilot?.name,
    });
  })();
  void notifyUser('pilot', pilotId, 'Trip completed', 'Earnings updated', {
    rideId,
    deepLink: `prilapilot://earnings`,
  });
  return fresh;
}

/**
 * The idempotent tail of complete(): mark paid, settle the money (once, see settleRideCompletion), free the
 * pilot. Safe to run any number of times, so a retried complete() can simply call it again. The ride sweeper calls it
 * too, for a trip whose complete() died half-way and was never retried.
 */
export async function finishCompletion(rideId: string, pilotId: string) {
  const current = await Ride.findById(rideId);
  if (current?.status === 'completed' && current.paymentStatus === 'paid') {
    await transition(rideId, 'completed', 'paid', {}, 'system').catch((e: unknown) => {
      if (!(e instanceof AppError) || e.code !== 'RIDE_STATE_INVALID') throw e; // someone else just did it
    });
  }
  await redeemCouponForRide(rideId).catch(() => undefined); // the coupon use is final once the trip is done
  const { settleRideCompletion } = await import('../ledger/service.js');
  await settleRideCompletion(rideId);
  // Referral progress: idempotent per ride, never throws, never blocks completion.
  const { processRideCompletion } = await import('../referrals/service.js');
  await processRideCompletion(rideId);
  // Free the pilot only if they have no other live ride.
  const stillBusy = await Ride.exists({ pilotId, status: { $in: ACTIVE_PILOT_STATUSES } });
  if (!stillBusy) {
    await Pilot.updateOne({ _id: pilotId }, { $set: { idle: true } });
    markPilotIdle(pilotId);
  }
  const fresh = await Ride.findById(rideId);
  return serializeRide(fresh!, { viewer: 'pilot' });
}

export async function cancel(
  app: FastifyInstance,
  actor: { id: string; role: 'rider' | 'pilot' | 'admin' | 'system' },
  rideId: string,
  reasonCode: string,
  reasonText?: string,
  opts: {
    feePaise?: number;
    /** The ride as the caller saw it when it worked out the fee etc.: refuse (409) if it has changed since. */
    expect?: { status: RideStatus; pilotId: string | null };
  } = {},
) {
  const ride = await Ride.findById(rideId);
  if (!ride) throw new AppError('NOT_FOUND', 'Ride not found', 404);
  const pilotAtRead = ride.pilotId ? String(ride.pilotId) : null;
  if (opts.expect && (ride.status !== opts.expect.status || pilotAtRead !== opts.expect.pilotId)) {
    throw new AppError('RIDE_STATE_INVALID', 'Ride changed. Refresh and try again.', 409);
  }

  let next: RideStatus;
  if (actor.role === 'rider') next = 'cancelled_by_rider';
  else if (actor.role === 'pilot') next = 'cancelled_by_pilot';
  else next = 'cancelled_by_system';

  if (!canTransition(ride.status as RideStatus, next)) {
    throw new AppError('RIDE_STATE_INVALID', 'Cannot cancel in this state', 409);
  }

  const fee =
    opts.feePaise ??
    (['pilot_assigned', 'pilot_arriving', 'pilot_arrived'].includes(ride.status) && actor.role === 'rider'
      ? ride.fare?.cancellationFeePaise ?? 0
      : 0);

  const updated = await transition(
    rideId,
    ride.status as RideStatus,
    next,
    {
      cancelReasonCode: reasonCode,
      cancelReasonText: reasonText,
      cancellationFeePaise: fee,
      ...(actor.role === 'rider' ? await cancelDueFields(fee) : {}),
    },
    actor.role,
    actor.id,
    // Revenue added in the same guarded write as the status change (never from a stale read).
    { platformRevenuePaise: fee },
    // Same status (guarded by transition) and same pilot as read: the fee and the pilot freed below must
    // match the ride actually cancelled. 0 matches → 409, nothing below runs.
    { pilotId: pilotAtRead },
  );

  if (actor.role === 'admin') {
    await AdminAuditLog.create({
      actor: actor.id,
      action: 'ride.cancel',
      key: 'ride',
      before: { status: ride.status },
      after: { status: next, reasonCode, reasonText: reasonText ?? null },
      meta: { rideId, riderId: String(ride.riderId), pilotId: pilotAtRead },
    });
  }
  await releaseOfferOnCancel(app, rideId);
  if (ride.pilotId) {
    await Pilot.updateOne({ _id: ride.pilotId }, { $set: { idle: true } });
    markPilotIdle(String(ride.pilotId));
    markDirty(String(ride.pilotId));
    emitToPilot(app, String(ride.pilotId), 'ride:updated', { rideId });
    leaveRoom(app, rideId, String(ride.pilotId)); // the ride is over for this pilot: no more live events
  }
  emitToRider(app, String(ride.riderId), 'ride:updated', { rideId });
  return serializeRide(updated, { viewer: actor.role === 'rider' ? 'rider' : actor.role === 'pilot' ? 'pilot' : 'admin' });
}

/* ───────────────────────── rider cancel (reason + fee + pilot block + rematch) ───────────────────────── */

const RIDER_CANCELLABLE: RideStatus[] = ['requested', 'searching', 'pilot_assigned', 'pilot_arriving', 'pilot_arrived'];

/**
 * Rider cancels. Free while searching, for pilot-fault reasons, and inside the grace window; otherwise the
 * fare rule's fee applies (default 0). A pilot-fault reason blocks that pilot for this rider for 30 minutes
 * and bumps the pilot's cancellationFlags. `rematch` keeps the ride and searches again without that pilot.
 */
export async function riderCancel(
  app: FastifyInstance,
  riderId: string,
  rideId: string,
  body: { reasonCode: string; reasonText?: string; rematch?: boolean },
) {
  const ride = await Ride.findOne({ _id: rideId, riderId });
  if (!ride) throw new AppError('NOT_FOUND', 'Ride not found', 404);
  if (ride.status === 'cancelled_by_rider') return serializeRide(ride); // retry / double tap
  if (ride.status === 'in_progress') {
    throw new AppError('RIDE_IN_PROGRESS', 'The trip has started. Call Prila support to cancel it.', 409);
  }
  if (!RIDER_CANCELLABLE.includes(ride.status as RideStatus)) {
    throw new AppError('RIDE_STATE_INVALID', 'This ride can no longer be cancelled', 409);
  }

  const pilotId = ride.pilotId ? String(ride.pilotId) : null;
  const faultReason = isPilotFaultReason(body.reasonCode);
  if (body.rematch && !(faultReason && pilotId)) {
    throw new AppError('VALIDATION_ERROR', 'Find another Captain needs a Captain-related reason', 400);
  }
  const identityMismatch = body.reasonCode === SHAKTHI_MISMATCH_REASON;
  if (identityMismatch) {
    if (!ride.shakthiRequested) throw new AppError('VALIDATION_ERROR', 'Only for Prila Shakthi rides', 400);
    if (!pilotId) throw new AppError('RIDE_STATE_INVALID', 'No Captain assigned yet', 409);
  }
  const fee = calculateCancellationFee(ride, body.reasonCode);

  // Block / flag the pilot only once this cancel has actually gone through (a lost race or a double tap
  // must not penalise the pilot).
  const penalisePilot = async () => {
    if (pilotId && faultReason) {
      await blockPilotForRider({ riderId, pilotId, rideId, reasonCode: body.reasonCode });
      await Pilot.updateOne({ _id: pilotId }, { $inc: { cancellationFlags: 1 } });
    }
  };

  if (!body.rematch) {
    let ended;
    try {
      // Guarded on the exact status + pilot the fee above was computed from: if a pilot accepted, or the pilot
      // cancelled back to searching, in the meantime, the rider gets a 409 and retries on the fresh state.
      ended = await cancel(app, { id: riderId, role: 'rider' }, rideId, body.reasonCode, body.reasonText, {
        feePaise: fee,
        expect: { status: ride.status as RideStatus, pilotId },
      });
    } catch (err) {
      // A concurrent double tap already cancelled it: same answer as the retry above.
      if (err instanceof AppError && err.code === 'RIDE_STATE_INVALID') {
        const now = await Ride.findOne({ _id: rideId, riderId, status: 'cancelled_by_rider' });
        if (now) return serializeRide(now);
      }
      throw err;
    }
    await penalisePilot();
    if (identityMismatch && pilotId) {
      // The ride is already cancelled (guarded on status): block the pair and alert ops, once.
      const { paused } = await reportIdentityMismatch(app, { rideId, pilotId, riderId });
      if (paused) return ended; // the pilot gets `pilot:safety_paused` instead of the ordinary cancel notice
    }
    if (pilotId) {
      void notifyEvent('RIDE_CANCELLED_BY_RIDER', pilotId, { rideId });
    }
    return ended;
  }

  // Rematch: same ride goes back to searching, previous pilot excluded.
  if (ride.shakthiRequested) await assertShakthiEligible(riderId, String(ride.cityId), ride.serviceType ?? '');
  const dispatchCfg = await getDispatchConfig();
  const matching = await getMatchingConfig();
  const searchSec = dispatchCfg.enabled ? dispatchCfg.maxSearchSec : matching.maxSearchTimeSec;
  const now = new Date();
  // Guarded on the exact status + pilot read above (the timeline entry below records that status as `from`).
  if (!['pilot_assigned', 'pilot_arriving', 'pilot_arrived'].includes(ride.status)) {
    throw new AppError('RIDE_STATE_INVALID', 'Ride changed. Refresh and try again.', 409);
  }
  const updated = await Ride.findOneAndUpdate(
    { _id: rideId, riderId, pilotId, status: ride.status },
    {
      $set: {
        status: 'searching',
        pilotId: null,
        acceptDeadlineAt: null,
        currentBatchPilotIds: [],
        lastPilotLocation: null,
        lastPilotLocationAt: null,
        pickupEtaSec: null,
        searchStartedAt: now,
        searchExpiresAt: new Date(now.getTime() + searchSec * 1000),
      },
      $addToSet: { skippedPilotIds: new Types.ObjectId(pilotId!) },
      $push: {
        timeline: {
          at: now,
          from: ride.status,
          to: 'searching',
          actor: 'rider',
          actorId: riderId,
          note: `rider_rematch:${body.reasonCode}`,
        },
      },
    },
    { returnDocument: 'after' },
  );
  if (!updated) throw new AppError('RIDE_STATE_INVALID', 'Ride changed. Refresh and try again.', 409);
  await penalisePilot();

  await Pilot.updateOne({ _id: pilotId }, { $set: { idle: true } });
  markPilotIdle(pilotId!);
  markDirty(pilotId!);
  invalidateActiveTrip(pilotId!);
  forgetRidePing(rideId);
  emitToPilot(app, pilotId!, 'ride:updated', { rideId });
  leaveRoom(app, rideId, pilotId!); // the replaced pilot must stop receiving this ride's live events
  emitToRider(app, riderId, 'ride:updated', { rideId });
  void notifyEvent('RIDE_CANCELLED_BY_RIDER', pilotId!, { rideId });

  if (dispatchCfg.enabled) await runBatchOffer(app, rideId);
  else await offerBatchLegacy(app, rideId);
  const fresh = await Ride.findById(rideId);
  return serializeRide(fresh ?? updated);
}

/**
 * Add one rating to a running average in ONE atomic update (no read-modify-write, no scan of old rides).
 * ratingSum is the exact total; legacy rows that only have avg/count are folded in on their first new rating.
 */
export async function addRating(model: typeof Pilot | typeof Rider, id: unknown, rating: number) {
  const count = { $ifNull: ['$ratingCount', 0] };
  const sum = { $ifNull: ['$ratingSum', { $multiply: [{ $ifNull: ['$ratingAvg', 0] }, count] }] };
  const newSum = { $add: [sum, rating] };
  const newCount = { $add: [count, 1] };
  await (model as typeof Pilot).updateOne(
    { _id: id },
    [
      {
        $set: {
          ratingSum: newSum,
          ratingCount: newCount,
          ratingAvg: { $round: [{ $divide: [newSum, newCount] }, 2] },
        },
      },
    ],
    { updatePipeline: true },
  );
}

/** Copy the pilot's fresh rating into their live dispatch entry, so ranking sees it without waiting for the next profile re-read. */
async function syncLivePilotRating(pilotId: string) {
  const live = locationStore.get(pilotId);
  if (!live) return;
  const p = await Pilot.findById(pilotId).select('ratingAvg ratingCount').lean();
  if (!p) return;
  locationStore.setStatus(pilotId, live.status, { ratingAvg: p.ratingAvg ?? undefined, ratingCount: p.ratingCount ?? 0 });
}

export async function rate(
  app: FastifyInstance,
  actor: { id: string; role: 'rider' | 'pilot' },
  rideId: string,
  rating: number,
  tags: string[],
) {
  const byRider = actor.role === 'rider';
  const ratedAtField = byRider ? 'pilotRatedAt' : 'riderRatedAt';
  // One atomic claim: only the first rating of this kind on a finished ride of this actor goes through, so a
  // double tap / retry can neither overwrite it nor be counted twice in the average.
  const updated = await Ride.findOneAndUpdate(
    {
      _id: rideId,
      ...(byRider ? { riderId: actor.id } : { pilotId: actor.id }),
      status: { $in: ['completed', 'paid'] },
      [ratedAtField]: null,
    },
    {
      $set: byRider
        ? { pilotRating: rating, pilotRatingTags: tags, pilotRatedAt: new Date() }
        : { riderRating: rating, riderRatingTags: tags, riderRatedAt: new Date() },
    },
    { returnDocument: 'after' },
  );
  if (!updated) {
    const ride = await Ride.findById(rideId).select('status riderId pilotId pilotRatedAt riderRatedAt').lean();
    if (!ride) throw new AppError('NOT_FOUND', 'Ride not found', 404);
    const mine = byRider ? String(ride.riderId) === actor.id : String(ride.pilotId ?? '') === actor.id;
    if (!mine) throw new AppError('FORBIDDEN', 'Forbidden', 403);
    if (!['completed', 'paid'].includes(ride.status)) {
      throw new AppError('RIDE_STATE_INVALID', 'Rate after completion', 409);
    }
    throw new AppError('ALREADY_RATED', 'You have already rated this ride', 409);
  }
  // Counted exactly once: only the call that won the claim above gets here.
  if (byRider) {
    if (updated.pilotId) {
      await addRating(Pilot, updated.pilotId, rating);
      await syncLivePilotRating(String(updated.pilotId));
      const { autoSuspendIfBelowLimits } = await import('../ledger/service.js');
      void autoSuspendIfBelowLimits(app, String(updated.pilotId));
    }
  } else {
    await addRating(Rider, updated.riderId, rating);
  }
  return serializeRide(updated, { viewer: byRider ? 'rider' : 'pilot' });
}

/** Admin ride detail: the normal ride plus readable rider / pilot (ids stay for compatibility). */
export async function getRideForAdmin(rideId: string, adminId: string) {
  const base = await getRide(rideId, { id: adminId, role: 'admin' });
  const openIssue = base.paymentIssue && !base.paymentIssue.resolvedAt ? base.paymentIssue : null;
  const [rider, pilot, disputedPaise] = await Promise.all([
    Rider.findById(base.riderId).select('name phone').lean(),
    base.pilotId ? Pilot.findById(base.pilotId).select('name phone vehicleType vehicleNumber').lean() : null,
    openIssue ? import('../ledger/service.js').then((m) => m.getDisputedPaise(rideId, base.pilotId)) : 0,
  ]);
  return {
    ...base,
    // Open "cash not collected" issue: what resolving it would move, so ops confirms the exact amount.
    ...(openIssue ? { paymentIssue: { ...openIssue, disputedPaise } } : {}),
    rider: { id: base.riderId, name: rider?.name ?? null, phone: rider?.phone ?? null },
    pilot: base.pilotId
      ? {
          id: base.pilotId,
          name: pilot?.name ?? null,
          phone: pilot?.phone ?? null,
          vehicleType: pilot?.vehicleType ?? null,
          vehicleNumber: pilot?.vehicleNumber ?? null,
        }
      : null,
  };
}

/** Never returned by any ride response, and they grow with every search: not worth reading on a 2-second poll. */
const RIDE_VIEW_FIELDS = '-dispatchLog -offeredPilotIds -startOtpHash';

/** Loads a ride for its rider, its pilot or an admin; throws 404 / 403 for anyone else. */
async function loadRideFor(rideId: string, viewer: { id: string; role: string }) {
  const ride = await Ride.findById(rideId).select(RIDE_VIEW_FIELDS).lean();
  if (!ride) throw new AppError('NOT_FOUND', 'Ride not found', 404);
  if (viewer.role === 'access' && String(ride.riderId) !== viewer.id) {
    throw new AppError('FORBIDDEN', 'Forbidden', 403);
  }
  if (viewer.role === 'pilot') {
    // Privacy: only the assigned pilot, or a pilot holding an UNEXPIRED open offer on a still-searching ride.
    // Offered-before / skipped / expired / taken-by-someone-else all lose access immediately.
    const isAssigned = !!ride.pilotId && String(ride.pilotId) === viewer.id;
    const openOffer =
      ride.status === 'searching' &&
      !!ride.acceptDeadlineAt &&
      ride.acceptDeadlineAt.getTime() > Date.now() &&
      (ride.currentBatchPilotIds ?? []).some((id) => String(id) === viewer.id) &&
      !(ride.skippedPilotIds ?? []).some((id) => String(id) === viewer.id);
    if (!isAssigned && !openOffer) throw new AppError('FORBIDDEN', 'Forbidden', 403);
  }
  // admin: allowed
  return ride;
}

/** Pilot / admin view of one ride. The rider's view (OTP, pilot card) is `riderRideView`. */
export async function getRide(rideId: string, viewer: { id: string; role: 'pilot' | 'admin' }) {
  return serializeRide(await loadRideFor(rideId, viewer), { viewer: viewer.role });
}

export async function listRides(
  filter: Record<string, unknown>,
  page: number,
  limit: number,
  viewer: RideViewer = 'rider',
) {
  const [items, total] = await Promise.all([
    Ride.find(filter)
      .select(RIDE_VIEW_FIELDS)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .maxTimeMS(HEAVY_QUERY_MAX_MS)
      .lean(),
    Ride.countDocuments(filter).maxTimeMS(HEAVY_QUERY_MAX_MS),
  ]);
  return { items: items.map((r) => serializeRide(r, { viewer })), page, limit, total };
}

/** The newest ride matching `filter`, or null. For the active-ride polls: no page count. */
export async function latestRide(filter: Record<string, unknown>, viewer: RideViewer) {
  const ride = await Ride.findOne(filter).select(RIDE_VIEW_FIELDS).sort({ createdAt: -1 }).lean();
  return ride ? serializeRide(ride, { viewer }) : null;
}

/** REST poll fallback when socket offer missed (industry: REST source of truth). */
export async function listPilotOffers(pilotId: string) {
  const rides = await Ride.find({
    status: 'searching',
    currentBatchPilotIds: new Types.ObjectId(pilotId),
    skippedPilotIds: { $ne: new Types.ObjectId(pilotId) },
    acceptDeadlineAt: { $gt: new Date() }, // never matches a missing deadline
  })
    .select(RIDE_VIEW_FIELDS)
    .sort({ updatedAt: -1 })
    .limit(5)
    .lean();
  const { estimatePilotNetPaise } = await import('../ledger/service.js');
  return {
    items: await Promise.all(
      rides.map(async (r) => ({
        ...serializeRide(r, { viewer: 'pilot' }),
        /** What this pilot would earn: shown on the offer card ("You earn"). */
        pilotNetPaise: await estimatePilotNetPaise(r).catch(() => null),
        acceptDeadlineAt: r.acceptDeadlineAt,
      })),
    ),
  };
}

const offlineOnRide = () => new AppError('ACTIVE_RIDE', 'Finish or cancel your current ride before going offline', 409);

/**
 * The pilot's own Online toggle. Going offline withdraws any ride offer they still hold; during a live ride it is
 * refused with 409 ACTIVE_RIDE.
 */
export async function setPilotOnline(
  app: FastifyInstance,
  pilotId: string,
  online: boolean,
  loc?: { lat: number; lng: number },
  meta?: { isMocked?: boolean; accuracyM?: number; recordedAt?: string | number },
) {
  if (online && meta?.isMocked === true) {
    // Going online from a mocked location is refused outright (and counted / flagged like a mocked ping).
    await flagMockLocation(pilotId, { lat: loc?.lat, lng: loc?.lng, via: 'go_online' });
    throw new AppError('MOCK_LOCATION', 'Fake / mock location is on. Turn it off to go online.', 403);
  }
  // No going offline in the middle of a trip, maintenance or not: an app that lost track of the ride would stop the
  // rider's tracking. Only this pilot toggle is refused; suspension and safety pause set the pilot offline themselves.
  if (!online && (await Ride.exists({ pilotId, status: { $in: ACTIVE_PILOT_STATUSES } }))) throw offlineOnRide();
  // Maintenance: nobody NEW goes online. A pilot on a live ride may still re-assert online (the app does on resume)
  // so the trip finishes; a pilot without one can still go offline.
  if (online && (await getMaintenanceState()).enabled && !(await Ride.exists({ pilotId, status: { $in: ACTIVE_PILOT_STATUSES } }))) {
    await assertNotInMaintenance();
  }
  if (online) {
    const { assertPilotCanGoOnline } = await import('../ledger/service.js');
    await assertPilotCanGoOnline(pilotId);
    const pilot = await Pilot.findById(pilotId).select({ vehicleType: 1, kycStatus: 1 }).lean();
    // Only admin-approved pilots can take rides (dispatch ignores others anyway — say so clearly).
    if (pilot?.kycStatus !== 'approved') {
      throw new AppError(
        'KYC_NOT_APPROVED',
        pilot?.kycStatus === 'pending'
          ? 'Your documents are under review. You can go online after Prila approves them.'
          : 'Complete your documents to go online.',
        403,
      );
    }
    await assertPilotInServiceArea(loc, pilot?.vehicleType);
  }
  const onTrip = online ? await Ride.exists({ pilotId, status: { $in: ACTIVE_PILOT_STATUSES } }) : null;
  const before = await Pilot.findOneAndUpdate(
    { _id: pilotId },
    { $set: { online, idle: online ? !onTrip : false } },
    { returnDocument: 'before' },
  ).select('online').lean();
  invalidatePilotProfile(pilotId); // the next ping re-reads eligibility (and forgets a recent "offline" verdict)
  if (!online) {
    // No new offers from here on, then take back the open ones. Each ends either withdrawn or accepted, so the
    // check below sees every accept that won.
    setLiveOnline(pilotId, false);
    await withdrawPilotOffers(app, pilotId);
  }
  // An accept may have won since the check above: put the pilot back online (never one that was suspended or paused
  // meanwhile) and refuse.
  if (!online && (await Ride.exists({ pilotId, status: { $in: ACTIVE_PILOT_STATUSES } }))) {
    if (before?.online) {
      const back = await Pilot.updateOne({ _id: pilotId, status: 'active', safetyPaused: { $ne: true } }, { $set: { online: true } });
      if (back.matchedCount) setLiveOnline(pilotId, true);
      invalidatePilotProfile(pilotId);
    }
    throw offlineOnRide();
  }
  if (!online) {
    markPilotOffline(pilotId);
  } else if (loc) {
    const fix = await ingestPilotLocation(pilotId, { ...loc, accuracyM: meta?.accuracyM, recordedAt: meta?.recordedAt ?? Date.now(), isMocked: false }, { forceOnline: true });
    // Stored only once it passed the same checks as any ping: a claimed position must never become the reference the
    // next one is checked against (off + on at the pickup used to do exactly that). Refused: the pilot is online and
    // the following pings place them.
    if (fix.ok) {
      await Pilot.updateOne(
        { _id: pilotId },
        { $set: { location: point(fix.state.lng, fix.state.lat), lastLocationAt: new Date(fix.state.updatedAt) } },
      );
      markDirty(pilotId);
    }
  }
  return { online };
}

export async function updatePilotLocation(
  app: FastifyInstance,
  pilotId: string,
  loc: {
    lat: number;
    lng: number;
    accuracyM?: number;
    headingDeg?: number;
    speedMps?: number;
    recordedAt?: string | number;
    isMocked?: boolean;
  },
) {
  const result = await ingestPilotLocation(pilotId, loc);
  // Standing still (inside the GPS jitter deadband): TTL already refreshed. No broadcast, no Mongo write, nothing new.
  if (result.ok && result.stationary) {
    return {
      ok: true,
      reason: undefined,
      outsideServiceArea: Boolean(result.state.outsideAreaMessage),
      message: result.state.outsideAreaMessage ?? null,
    };
  }
  if (result.ok || result.tracked) {
    markDirty(pilotId);
  } else {
    app.log.warn({ pilotId, reason: result.reason }, 'pilot location ping rejected');
  }

  // The pilot's active trip comes from the in-memory trip cache (never trusted from the client): a routine ping
  // costs no Mongo read. A pilot who is offline mid-trip is still on the trip, so the rider keeps seeing the vehicle
  // even though dispatch ignores it. Only a fix that passed the intake checks is ever written to the ride: `arrived`
  // and the trip checks trust it.
  const forwardable = result.ok || result.tracked === true;
  const trip = forwardable ? await getActiveTrip(pilotId) : null;
  if (trip) {
    const rawHeading = result.ok ? result.state.headingDeg : loc.headingDeg;
    const heading = rawHeading != null ? ((rawHeading % 360) + 360) % 360 : 0;
    const now = new Date();
    const nowMs = now.getTime();
    // Live frames to the rider go out on EVERY ping...
    const payload = {
      rideId: trip.rideId,
      pilotId,
      lat: loc.lat,
      lng: loc.lng,
      heading,
      vehicleType: (result.ok ? result.state.vehicleType : null) ?? null,
      at: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    const room = app.io?.of('/rider').to(`ride:${trip.rideId}`);
    room?.emit('ride:location', payload); // existing event name, kept for current clients
    room?.emit('pilot:location_update', payload);

    // ...but Mongo is written at most every LOCATION_WRITE_EVERY_MS per ride, in ONE update that also carries the
    // breadcrumb when one is due (sampled: every CRUMB_EVERY_MS and only after real movement, plus a slow heartbeat).
    const ps = pingStateFor(trip.rideId);
    const moved =
      ps.crumbLat == null || ps.crumbLng == null
        ? Infinity
        : haversineM({ lat: ps.crumbLat, lng: ps.crumbLng }, { lat: loc.lat, lng: loc.lng });
    const crumbDue =
      trip.status === 'in_progress' &&
      (ps.crumbAt === 0 ||
        (nowMs - ps.crumbAt >= CRUMB_EVERY_MS && moved >= CRUMB_MIN_MOVE_M) ||
        nowMs - ps.crumbAt >= CRUMB_HEARTBEAT_MS);
    const locDue = nowMs - ps.locAt >= LOCATION_WRITE_EVERY_MS;
    if (locDue || crumbDue) {
      ps.locAt = nowMs;
      if (crumbDue) {
        ps.crumbAt = nowMs;
        ps.crumbLat = loc.lat;
        ps.crumbLng = loc.lng;
      }
      const written = await Ride.updateOne(
        { _id: trip.rideId, pilotId, ...(crumbDue ? { status: 'in_progress' } : {}) },
        {
          $set: {
            lastPilotLocation: point(loc.lng, loc.lat),
            lastPilotLocationAt: now,
            lastPilotHeading: heading,
          },
          ...(crumbDue
            ? { $push: { breadcrumbs: { $each: [[loc.lng, loc.lat, nowMs]], $slice: -BREADCRUMB_MAX } } }
            : {}),
        },
      ).catch((err: unknown) => {
        app.log.warn({ err, rideId: trip.rideId }, 'pilot location write failed');
        return null;
      });
      // Nothing matched: the cached trip was stale (ride ended / changed hands). Re-read it on the next ping.
      if (written && written.matchedCount === 0) invalidateActiveTrip(pilotId);
    }

    // Once per ride: Captain within ~300 m of the pickup, before the trip starts.
    if (
      trip.pickup &&
      !trip.nearbyNotified &&
      (trip.status === 'pilot_assigned' || trip.status === 'pilot_arriving') &&
      haversineM({ lat: loc.lat, lng: loc.lng }, { lat: trip.pickup[1], lng: trip.pickup[0] }) < 300
    ) {
      trip.nearbyNotified = true; // cached object: no second attempt from the next ping
      const claimed = await Ride.updateOne(
        { _id: trip.rideId, nearbyNotifiedAt: { $exists: false } },
        { $set: { nearbyNotifiedAt: now } },
      );
      if (claimed.modifiedCount === 1) {
        const otp = (await Ride.findById(trip.rideId).select('startOtpHint').lean())?.startOtpHint ?? undefined;
        void notifyEvent('RIDE_NEARBY', trip.riderId, { rideId: trip.rideId, otp });
      }
    }
  }
  return {
    ok: result.ok,
    reason: result.ok ? undefined : result.reason,
    // Pilot is online but outside every service zone: the app shows this and they get no rides here.
    outsideServiceArea: result.ok ? Boolean(result.state.outsideAreaMessage) : undefined,
    message: result.ok ? (result.state.outsideAreaMessage ?? null) : null,
  };
}

/** The pilot's part is over: from here on their app shows the area only, never the rider's exact address. */
const ENDED_FOR_PILOT: RideStatus[] = ['completed', 'paid', 'cancelled_by_rider', 'cancelled_by_pilot', 'cancelled_by_system', 'no_pilot_found'];

/** Statuses where the rider may call the assigned pilot: from assignment until pickup. */
const PILOT_PHONE_VISIBLE: RideStatus[] = ['pilot_assigned', 'pilot_arriving', 'pilot_arrived'];

/**
 * Who the serialized ride is for. Safety: a pilot never gets the rating, cancel reason or complaint a rider left on a
 * ride (a bad rating next to an address invites retaliation), and gets no exact address once the ride is over.
 * Money internals are NOT the rider's business:
 *  - 'rider' (default, the safest): no commission / pilot net / platform revenue / fare.configVersion / actor ids.
 *  - 'pilot': also sees their own `commissionPaise` and `pilotNetPaise` (Ride Details, offer card).
 *  - 'admin': everything, including `platformRevenuePaise`, suspicious-trip markers and actor ids.
 */
export type RideViewer = 'rider' | 'pilot' | 'admin';

type RideDoc = InstanceType<typeof Ride>;
const docToPlain = (ride: RideDoc) => ride.toObject();
type RidePlain = ReturnType<typeof docToPlain>;

/** Plain data of a hydrated or a lean ride. Lean reads skip Mongoose defaults, so rides saved before a field existed get them here. */
function plainRide(ride: RideDoc | RidePlain): RidePlain {
  if ('toObject' in ride) return docToPlain(ride);
  const r = ride;
  return {
    ...r,
    fareTotalPaise: r.fareTotalPaise ?? 0,
    paymentMethod: r.paymentMethod ?? 'cash',
    paymentStatus: r.paymentStatus ?? 'unpaid',
    cancellationFeePaise: r.cancellationFeePaise ?? 0,
    timeline: r.timeline ?? [],
    ...(r.fare ? { fare: { ...r.fare, discountPaise: r.fare.discountPaise ?? 0, boostPaise: r.fare.boostPaise ?? 0 } } : {}),
  };
}

export function serializeRide(
  ride: RideDoc | RidePlain,
  opts?: { includeOtp?: boolean; pilotPhone?: string | null; viewer?: RideViewer },
) {
  const viewer: RideViewer = opts?.viewer ?? 'rider';
  const o = plainRide(ride);
  const fare =
    viewer === 'admin' || !o.fare
      ? o.fare
      : (() => {
          const { configVersion: _v, ...rest } = o.fare as unknown as Record<string, unknown>;
          return rest;
        })();
  const timeline =
    viewer === 'admin'
      ? o.timeline
      : (o.timeline ?? []).map((t) => {
          const { actorId: _a, ...rest } = t as unknown as Record<string, unknown>;
          // e.g. `rider_rematch:CAPTAIN_ASKED_EXTRA_MONEY`
          if (viewer === 'pilot' && rest.actor === 'rider') delete rest.note;
          return rest;
        });
  const pastForPilot = viewer === 'pilot' && ENDED_FOR_PILOT.includes(o.status);
  // Rider-facing only (caller passes opts.pilotPhone), and never after pickup starts.
  const pilotPhone =
    o.pilotId && PILOT_PHONE_VISIBLE.includes(o.status) && opts?.pilotPhone
      ? normalizePhone(opts.pilotPhone) || null
      : null;
  return {
    id: String(o._id),
    status: o.status,
    riderId: String(o.riderId),
    pilotId: o.pilotId ? String(o.pilotId) : null,
    serviceType: o.serviceType,
    pickup: pastForPilot ? pastPlaceForPilot(o.pickup) : o.pickup,
    drop: pastForPilot ? pastPlaceForPilot(o.drop) : o.drop,
    distanceM: o.distanceM,
    durationSec: o.durationSec,
    routePolyline: pastForPilot ? null : (o.routePolyline ?? null),
    fare,
    fareTotalPaise: o.fareTotalPaise,
    /** Coupon snapshot; originalFarePaise is the pre-discount fare (pilot pay base). */
    couponCode: o.couponCode ?? null,
    originalFarePaise: o.originalFarePaise ?? null,
    discountPaise: o.discountPaise ?? 0,
    finalFarePaise: o.finalFarePaise ?? null,
    /** What the rider added to attract a pilot; already inside fareTotalPaise. */
    boostPaise: o.boostPaise ?? 0,
    /** Pickup waiting: set at arrival (arrivedAt + terms); waitingSeconds and fare.waitingPaise once the trip starts. */
    arrivedAt: o.arrivedAt ?? null,
    waitingSeconds: o.waitingSeconds ?? null,
    freeWaitSeconds: o.freeWaitSeconds ?? null,
    waitingPerMinutePaise: o.waitingPerMinutePaise ?? null,
    ...(viewer === 'rider' ? {} : { pilotNetPaise: o.pilotNetPaise, commissionPaise: o.commissionPaise }),
    ...(viewer === 'admin'
      ? { platformRevenuePaise: o.platformRevenuePaise ?? 0, suspiciousTrip: o.suspiciousTrip === true, suspiciousReasons: o.suspiciousReasons ?? [] }
      : {}),
    paymentMethod: o.paymentMethod,
    paymentStatus: o.paymentStatus,
    payAt: o.payAt ?? null,
    paymentIssue:
      viewer !== 'admin' && o.paymentIssue // who closed it, the note and the amount are for admins only
        ? { code: o.paymentIssue.code, at: o.paymentIssue.at, resolvedAt: o.paymentIssue.resolvedAt ?? null }
        : (o.paymentIssue ?? null),
    /** True when a pilot cancelled and we are finding another one. */
    reassigned: (o.pilotCancellations?.length ?? 0) > 0,
    pilotCancelCount: o.pilotCancellations?.length ?? 0,
    pickupEtaSec: o.pickupEtaSec,
    shakti: o.shakthiRequested === true, // old app name
    shakthiRequested: o.shakthiRequested === true,
    acceptDeadlineAt: o.acceptDeadlineAt,
    searchExpiresAt: o.searchExpiresAt,
    timeline,
    lastPilotLocation: pastForPilot ? null : o.lastPilotLocation, // ends at the drop's door
    lastPilotLocationAt: o.lastPilotLocationAt,
    lastPilotHeading: o.lastPilotHeading ?? null,
    startOtp: opts?.includeOtp ? o.startOtpHint : undefined,
    riderRating: o.riderRating,
    ...(viewer === 'pilot' ? {} : { pilotRating: o.pilotRating }),
    cancelReasonCode: viewer === 'pilot' && o.status === 'cancelled_by_rider' ? undefined : o.cancelReasonCode,
    /** Fee (paise) if the rider cancels now for a rider-side reason; pilot-fault reasons are always free. */
    cancelFeePaise: calculateCancellationFee(o, 'PLAN_CHANGED'),
    /** Fee for cancelling this ride (0 = none); null on legacy rows. It goes to Prila, so the pilot app (which shows it as earnings) gets 0. */
    cancellationFeePaise: viewer === 'pilot' ? 0 : (o.cancellationFeePaise ?? null),
    ...(viewer === 'admin' ? { cancelFeeStatus: o.cancelFeeStatus ?? null, cancelFeeRideId: o.cancelFeeRideId ? String(o.cancelFeeRideId) : null } : {}),
    /** Pilot's number, only while status is pilot_assigned / pilot_arriving / pilot_arrived. */
    pilotPhone,
    /** Trip history: when it started / finished and what was actually driven (null until measured). */
    startedAt: o.startedAt ?? null,
    completedAt: o.completedAt ?? null,
    actualDistanceM: o.actualDistanceMeters ?? null,
    actualDurationSec: o.actualDurationSec ?? null,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
  };
}

async function notifyUser(
  typ: 'rider' | 'pilot',
  userId: string,
  title: string,
  body: string,
  data?: Record<string, string>,
) {
  try {
    const { pushToUser } = await import('../push/devices.js');
    const { createInboxNotification } = await import('../push/inbox.js');
    await pushToUser(typ, userId, title, body, data);
    await createInboxNotification({ userId, typ, title, body, data });
  } catch {
    /* push optional */
  }
}

export function emitToRider(app: FastifyInstance, riderId: string, event: string, payload: unknown) {
  try {
    app.io?.of('/rider').to(`rider:${riderId}`).emit(event, payload);
  } catch {
    /* socket optional in tests */
  }
}

/** Take a pilot's sockets out of a ride's room (reassignment / cancel) so they stop receiving its live events. */
function leaveRoom(app: FastifyInstance, rideId: string, pilotId: string) {
  if (!app.io) return;
  const io = app.io;
  void import('../socket/index.js')
    .then((m) => m.leaveRideRoom(io, rideId, pilotId))
    .catch(() => undefined);
}

function emitToPilot(app: FastifyInstance, pilotId: string, event: string, payload: unknown) {
  try {
    app.io?.of('/pilot').to(`pilot:${pilotId}`).emit(event, payload);
  } catch {
    /* socket optional in tests */
  }
}

/* ───────────────────────── pilot cancel → find another pilot ───────────────────────── */

/** `reasonCode` of a ride taken from its pilot by a suspension. Never counted as a cancel by the pilot. */
export const PILOT_SUSPENDED = 'pilot_suspended';

const PILOT_CANCELLABLE: RideStatus[] = ['pilot_assigned', 'pilot_arriving', 'pilot_arrived'];

/**
 * Pilot cancels after accepting (before the trip starts). The rider is NOT cancelled:
 * the ride goes back to searching (this pilot excluded) and the rider sees
 * "Your pilot cancelled, finding another pilot". No fee, no pilot penalty (counted only).
 * Exception: parcel sender refused to pay at pickup → the request ends.
 */
export async function pilotCancel(
  app: FastifyInstance,
  pilotId: string,
  rideId: string,
  reasonCode: string,
  reasonText?: string,
) {
  const ride = await Ride.findOne({ _id: rideId, pilotId });
  if (!ride) throw new AppError('NOT_FOUND', 'Ride not found', 404);
  if (ride.status === 'in_progress') {
    throw new AppError('RIDE_IN_PROGRESS', 'The trip has started. Call Prila support to cancel it.', 409);
  }
  if (!PILOT_CANCELLABLE.includes(ride.status as RideStatus)) {
    throw new AppError('RIDE_STATE_INVALID', 'This ride can no longer be cancelled', 409);
  }

  const maleReport = reasonCode === 'MALE_PASSENGER_ON_SHAKTHI';
  if (maleReport) {
    if (!ride.shakthiRequested) throw new AppError('VALIDATION_ERROR', 'Only for Prila Shakthi rides', 400);
    const pilot = await Pilot.findById(pilotId).select('gender').lean();
    if (pilot?.gender !== 'female') throw new AppError('FORBIDDEN', 'Only for women pilots', 403);
  }

  if (reasonCode === 'sender_refused_payment') {
    if (ride.payAt !== 'pickup') throw new AppError('VALIDATION_ERROR', 'Only for parcels paid at pickup', 400);
    // Cancel first (it is guarded on the current status), count the pilot's cancellation only if it went through:
    // a double tap can no longer flag the pilot twice.
    const ended = await cancel(app, { id: pilotId, role: 'pilot' }, rideId, reasonCode, reasonText, {
      expect: { status: ride.status as RideStatus, pilotId }, // still this pilot's ride, in the state checked above
    });
    await Pilot.updateOne({ _id: pilotId }, { $inc: { cancelCount: 1 } });
    void notifyEvent('RIDE_CANCELLED_BY_PILOT', String(ride.riderId), {
      rideId,
      note: 'The pilot could not collect the parcel fare at pickup.',
    });
    return ended;
  }

  const updated = await takeRideFromPilot(app, ride, pilotId, {
    actor: 'pilot',
    actorId: pilotId,
    reasonCode,
    reasonText,
    note: `pilot_cancel:${reasonCode}`,
  });
  // A Shakthi male-passenger report is never held against the pilot (no cancel count / penalty).
  if (maleReport) await recordMaleRiderStrike({ rideId, pilotId, riderId: String(updated.riderId) });
  else {
    await Pilot.updateOne({ _id: pilotId }, { $inc: { cancelCount: 1 } });
    const { autoSuspendIfBelowLimits } = await import('../ledger/service.js');
    void autoSuspendIfBelowLimits(app, pilotId);
  }
  await searchAgain(app, rideId);
  return { ok: true, rideId, status: 'searching' };
}

/**
 * The ride goes back to searching without this pilot, who is free again; both sides are told. The caller then runs
 * `searchAgain`. Throws 409 when the ride is no longer in the status of `ride`.
 */
async function takeRideFromPilot(
  app: FastifyInstance,
  ride: RideDoc,
  pilotId: string,
  by: { actor: 'pilot' | 'admin' | 'system'; actorId: string; reasonCode: string; reasonText?: string; note: string },
) {
  const rideId = String(ride._id);
  const { reasonCode, reasonText } = by;
  const dispatchCfg = await getDispatchConfig();
  const matching = await getMatchingConfig();
  const searchSec = dispatchCfg.enabled ? dispatchCfg.maxSearchSec : matching.maxSearchTimeSec;
  const now = new Date();
  const updated = await Ride.findOneAndUpdate(
    // The exact status the caller read (recorded as the timeline's `from`): a ride that moved on meanwhile is a 409.
    { _id: rideId, pilotId, status: ride.status },
    {
      $set: {
        status: 'searching',
        pilotId: null,
        acceptDeadlineAt: null,
        lastPilotLocation: null,
        lastPilotLocationAt: null,
        pickupEtaSec: null,
        searchStartedAt: now,
        searchExpiresAt: new Date(now.getTime() + searchSec * 1000),
      },
      $addToSet: { skippedPilotIds: new Types.ObjectId(pilotId) },
      $push: {
        pilotCancellations: { pilotId: new Types.ObjectId(pilotId), at: now, reasonCode, reasonText },
        timeline: { at: now, from: ride.status, to: 'searching', actor: by.actor, actorId: by.actorId, note: by.note },
      },
    },
    { returnDocument: 'after' },
  );
  if (!updated) throw new AppError('RIDE_STATE_INVALID', 'Ride changed. Refresh and try again.', 409);

  await Pilot.updateOne({ _id: pilotId }, { $set: { idle: true } });
  markPilotIdle(pilotId);
  markDirty(pilotId);
  invalidateActiveTrip(pilotId);
  forgetRidePing(rideId);
  leaveRoom(app, rideId, pilotId);

  emitToPilot(app, pilotId, 'ride:updated', { rideId });
  emitToRider(app, String(updated.riderId), 'ride:pilot_cancelled', { rideId });
  emitToRider(app, String(updated.riderId), 'ride:updated', { rideId });
  void notifyEvent('RIDE_REMATCHING', String(updated.riderId), { rideId });
  return updated;
}

async function searchAgain(app: FastifyInstance, rideId: string) {
  if ((await getDispatchConfig()).enabled) await runBatchOffer(app, rideId);
  else await offerBatchLegacy(app, rideId);
}

/**
 * A suspended pilot is logged out, so they can neither finish nor cancel the ride they hold, and a rider cannot cancel a
 * started trip: the rider would be stuck. Before pickup the ride goes back to searching without this pilot; a started
 * trip ends here, free of charge. Returns what happened to the ride, null when the pilot had none.
 */
export async function releaseRideOfSuspendedPilot(app: FastifyInstance, actorId: string, pilotId: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const ride = await Ride.findOne({ pilotId, status: { $in: ACTIVE_PILOT_STATUSES } }); // at most one (unique index)
    if (!ride) return null;
    const rideId = String(ride._id);
    try {
      if (ride.status !== 'in_progress') {
        await takeRideFromPilot(app, ride, pilotId, { actor: 'admin', actorId, reasonCode: PILOT_SUSPENDED, note: PILOT_SUSPENDED });
        void searchAgain(app, rideId).catch((err) => app.log.error({ err, rideId }, 'search after pilot suspension failed'));
        return { rideId, outcome: 'searching_again' as const };
      }
      await cancel(app, { id: actorId, role: 'system' }, rideId, PILOT_SUSPENDED, 'The pilot was suspended during the trip', {
        feePaise: 0,
        expect: { status: 'in_progress', pilotId },
      });
      void notifyEvent('RIDE_CANCELLED_BY_PILOT', String(ride.riderId), {
        rideId,
        note: 'Your ride was ended by Prila. You were not charged. If you need help, call Prila support.',
      });
      return { rideId, outcome: 'ended' as const };
    } catch (err) {
      // The ride moved on at this very moment (started, completed, cancelled): look again.
      if (!(err instanceof AppError && err.code === 'RIDE_STATE_INVALID')) throw err;
    }
  }
  return null;
}

/* ───────────────────────── parcel: call the sender ───────────────────────── */

/**
 * Sender's phone for the assigned pilot of an active parcel (e.g. receiver refuses to pay).
 * Only while the parcel is active; each lookup is counted. Real number (no masking yet).
 */
export async function senderContact(pilotId: string, rideId: string) {
  const ride = await Ride.findOne({ _id: rideId, pilotId });
  if (!ride) throw new AppError('NOT_FOUND', 'Ride not found', 404);
  if (ride.serviceType !== 'parcel') throw new AppError('FORBIDDEN', 'Only for parcels', 403);
  if (!['pilot_arriving', 'pilot_arrived', 'in_progress'].includes(ride.status)) {
    throw new AppError('RIDE_STATE_INVALID', 'Only during an active parcel delivery', 409);
  }
  const rider = await Rider.findById(ride.riderId).select('phone name').lean();
  if (!rider?.phone) throw new AppError('NOT_FOUND', 'Sender number not available', 404);
  await Ride.updateOne({ _id: rideId }, { $inc: { senderContactViews: 1 } });
  return { name: rider.name ?? null, phone: rider.phone };
}

/* ───────────────────────── passenger ride: call the rider ───────────────────────── */

/** Pickup stages only: the rider's number is gone once the trip starts (or ends / is cancelled). */
export const RIDER_CONTACT_STATUSES = ['pilot_assigned', 'pilot_arriving', 'pilot_arrived'];

/**
 * Rider's phone for the assigned pilot of a passenger ride, so they can call before pickup.
 * Never part of the ride payload; fetched on tap. Real number (no masking yet).
 */
export async function riderContact(pilotId: string, rideId: string) {
  const ride = await Ride.findOne({ _id: rideId, pilotId });
  if (!ride) throw new AppError('NOT_FOUND', 'Ride not found', 404);
  if (ride.serviceType === 'parcel') throw new AppError('FORBIDDEN', 'Use sender contact for parcels', 403);
  if (!RIDER_CONTACT_STATUSES.includes(ride.status)) {
    throw new AppError('RIDE_STATE_INVALID', 'Only before the trip starts', 409);
  }
  const rider = await Rider.findById(ride.riderId).select('phone').lean();
  if (!rider?.phone) throw new AppError('NOT_FOUND', 'Rider number not available', 404);
  return { phone: rider.phone };
}

/* ───────────────────────── rider: who is coming ───────────────────────── */

const PILOT_CARD_STATUSES = ['pilot_assigned', 'pilot_arriving', 'pilot_arrived', 'in_progress'];

/** Pilot card for the rider: name, approved photo, vehicle, rating. Never the pilot's phone. */
export async function pilotCardFor(ride: { status?: string | null; pilotId?: unknown }) {
  const p = await cardPilot(ride);
  return p ? pilotCard(p) : null;
}

/** One read for everything a rider poll needs about the pilot; `phone` is for the ride's `pilotPhone`, never the card. */
async function cardPilot(ride: { status?: string | null; pilotId?: unknown }) {
  if (!ride.pilotId || !PILOT_CARD_STATUSES.includes(ride.status ?? '')) return null;
  return Pilot.findById(ride.pilotId).select('name phone vehicleType vehicleNumber ratingAvg ratingCount photoKey').lean();
}

async function pilotCard(p: NonNullable<Awaited<ReturnType<typeof cardPilot>>>) {
  const { pilotPhotoUrl } = await import('../uploads/service.js');
  return {
    name: p.name ?? null,
    vehicleType: p.vehicleType ?? null,
    vehicleNumber: p.vehicleNumber ?? null,
    rating: p.ratingAvg ? Math.round(p.ratingAvg * 10) / 10 : null,
    ratingCount: p.ratingCount ?? 0,
    photoUrl: p.photoKey ? await pilotPhotoUrl(p.photoKey) : null,
  };
}

const FINISHED_WITH_PILOT = ['completed', 'paid'];

/**
 * Finished trips show who drove in the rider's history. Only the first name-level detail is shared:
 * no photo, plate, rating or phone (the full card is for rides in progress).
 */
export async function pilotNamesFor(rides: { status?: string | null; pilotId?: unknown }[]) {
  const ids = [
    ...new Set(
      rides.filter((r) => r.pilotId && FINISHED_WITH_PILOT.includes(r.status ?? '')).map((r) => String(r.pilotId)),
    ),
  ];
  const names = new Map<string, string>();
  if (ids.length === 0) return names;
  const pilots = await Pilot.find({ _id: { $in: ids } }).select('name').lean();
  for (const p of pilots) if (p.name) names.set(String(p._id), p.name);
  return names;
}

/** Rider's view of a ride: the ride + the pilot card (name only once the trip is finished). */
export async function riderRideView(rideId: string, riderId: string) {
  const ride = await loadRideFor(rideId, { id: riderId, role: 'access' });
  const pilot = await cardPilot(ride);
  const data = serializeRide(ride, {
    includeOtp: PILOT_PHONE_VISIBLE.includes(ride.status),
    pilotPhone: pilot?.phone ?? null, // serializeRide shows it before pickup only
    viewer: 'rider',
  });
  if (pilot) return { ...data, pilot: await pilotCard(pilot) };
  const name = (await pilotNamesFor([data])).get(String(data.pilotId));
  return { ...data, pilot: name ? { name } : null };
}

/** Rider's ride history with the driver's name on finished trips. */
export async function riderRideHistory(riderId: string, page: number, limit: number) {
  const data = await listRides({ riderId }, page, limit, 'rider');
  const names = await pilotNamesFor(data.items);
  return {
    ...data,
    items: data.items.map((r) => {
      const name = r.pilotId ? names.get(String(r.pilotId)) : undefined;
      return name ? { ...r, pilot: { name } } : r;
    }),
  };
}

/* ───────────────────────── admin: cash not collected ───────────────────────── */

export async function listPaymentIssues(open: boolean, page: number, limit: number) {
  const filter = open
    ? { 'paymentIssue.code': { $exists: true }, 'paymentIssue.resolvedAt': null }
    : { 'paymentIssue.resolvedAt': { $ne: null } };
  return listRides(filter, page, limit, 'admin');
}

/**
 * Ops closes a "cash not collected" issue. The commission held as disputed dues at settlement is settled here:
 * `collected` (default) -> becomes real cash dues the pilot owes; `waived` -> cleared. Audited; safe to retry
 * (the wallet move and the audit row are idempotent, and the issue only closes once).
 */
export async function resolvePaymentIssue(
  actor: string,
  rideId: string,
  note: string,
  outcome: 'collected' | 'waived' = 'collected',
) {
  const openFilter = { _id: rideId, 'paymentIssue.code': { $exists: true }, 'paymentIssue.resolvedAt': null };
  if (!(await Ride.exists(openFilter))) throw new AppError('NOT_FOUND', 'No open payment issue on this ride', 404);
  // Money, then the audit row, then close the issue. All three happen once, and the issue stays open until the first
  // two are stored, so a crash or a failed audit write is fixed by simply resolving it again.
  const { auditOnce, resolveDisputedDues } = await import('../ledger/service.js');
  const settledPaise = await resolveDisputedDues(actor, rideId, outcome, note); // 409 if the money already moved the other way
  // First writer wins: if another admin (or an earlier, stopped call) already recorded this, their row comes back.
  const row = await auditOnce(`payment_issue.resolve:${rideId}`, {
    actor,
    action: 'payment_issue.resolve',
    key: 'payments',
    before: { resolved: false },
    after: { resolved: true, outcome },
    meta: { rideId, outcome, disputedPaise: settledPaise, note },
  });
  const recorded = row.meta as { outcome: 'collected' | 'waived'; note: string };
  if (recorded.outcome !== outcome) {
    throw new AppError(
      'PAYMENT_ISSUE_CONFLICT',
      `This payment issue was already settled as "${recorded.outcome}". Refresh the ride before doing anything else.`,
      409,
      { outcome: recorded.outcome },
    );
  }
  const updated = await Ride.findOneAndUpdate(
    openFilter,
    {
      $set: {
        'paymentIssue.resolvedAt': new Date(),
        'paymentIssue.resolvedBy': row.actor,
        'paymentIssue.resolutionNote': recorded.note,
        'paymentIssue.outcome': outcome,
        'paymentIssue.disputedPaise': settledPaise,
      },
    },
    { returnDocument: 'after' },
  );
  if (!updated) {
    // Another admin closed it (same outcome) between our check and now: answer with the stored state.
    const done = await Ride.findById(rideId);
    if (!done) throw new AppError('NOT_FOUND', 'No open payment issue on this ride', 404);
    return serializeRide(done, { viewer: 'admin' });
  }
  return serializeRide(updated, { viewer: 'admin' });
}
