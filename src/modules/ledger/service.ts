import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { Types } from 'mongoose';
import { getLiveOnlinePilotIds } from '../dispatch/liveOnline.js';
import { HEAVY_QUERY_MAX_MS } from '../../lib/db.js';
import { AppError } from '../../lib/errors.js';
import { createLogger } from '../../lib/logger.js';
import { AdminAuditLog, ConfigSingleton } from '../app/model.js';
import { Pilot } from '../auth/model.js';
import { banPilotPhone, unbanPilotPhone } from '../auth/phoneHistory.js';
import { cancelDuesOf, markCancelDuesCollected, releaseCancelDues } from '../rides/cancelDues.js';
import { Ride } from '../rides/model.js';
import { ACTIVE_PILOT_STATUSES } from '../rides/stateMachine.js';
import { recordFlag } from '../fraud/service.js';
import { pilotRideCounts } from './pilotRideHistory.js';
import { istDayBounds } from '../admin/ist.js';
import { resolveCommission } from './commission.js';
import { IncentiveRule, LedgerEntry, PilotWallet, PayoutRequest, SettlementClaim } from './model.js';

let logger: ReturnType<typeof createLogger> | undefined;
const log = () => (logger ??= createLogger());

async function ensureWallet(pilotId: string) {
  const w = await PilotWallet.findOne({ pilotId });
  if (w) return w;
  try {
    return await PilotWallet.create({ pilotId });
  } catch (e: unknown) {
    // Two first-ever rides settling together: the other call created it.
    if (e && typeof e === 'object' && (e as { code?: number }).code === 11000) return (await PilotWallet.findOne({ pilotId }))!;
    throw e;
  }
}

async function appendLedger(input: {
  type: string;
  party: 'pilot' | 'platform' | 'rider';
  amountPaise: number;
  pilotId?: string;
  riderId?: string;
  rideId?: string;
  payoutId?: string;
  idempotencyKey: string;
  meta?: Record<string, unknown>;
  note?: string;
  balanceAfterPaise?: number;
  duesAfterPaise?: number;
  status?: 'posted' | 'pending' | 'disputed' | 'resolved';
  createdAt?: Date;
}) {
  try {
    return await LedgerEntry.create(input as never);
  } catch (e: unknown) {
    // Idempotent retry
    if (e && typeof e === 'object' && 'code' in e && (e as { code?: number }).code === 11000) {
      return LedgerEntry.findOne({ idempotencyKey: input.idempotencyKey });
    }
    throw e;
  }
}

/** Coupon / offer discount Prila absorbed on this ride (paise). The rider paid this much less; the pilot did not. */
export function discountOf(ride: { discountPaise?: number | null; fare?: { discountPaise?: number | null } | null }): number {
  return Math.max(0, ride.discountPaise ?? ride.fare?.discountPaise ?? 0);
}

/**
 * What the pilot will earn from a ride, BEFORE it is done: fare minus commission and platform fee, using the
 * same maths as settlement (the rider's fare boost is outside the commission base). Shown on the offer card.
 */
export async function estimatePilotNetPaise(ride: {
  cityId?: unknown;
  serviceType?: string | null;
  fareTotalPaise?: number | null;
  boostPaise?: number | null;
  discountPaise?: number | null;
  fare?: {
    totalPaise?: number | null;
    platformFeePaise?: number | null;
    discountPaise?: number | null;
    waitingPaise?: number | null;
    cancelDuesPaise?: number | null;
  } | null;
}): Promise<number> {
  // Pilot pay is on the PRE-discount fare: Prila absorbs any coupon discount. Earlier cancel fees are Prila's money.
  const gross = (ride.fareTotalPaise ?? ride.fare?.totalPaise ?? 0) - cancelDuesOf(ride) + discountOf(ride);
  const boost = Math.min(ride.boostPaise ?? 0, gross);
  // Pickup waiting (already inside the fare total) is commission-free too, like the boost.
  const waiting = Math.min(Math.max(0, ride.fare?.waitingPaise ?? 0), gross - boost);
  const commission = await resolveCommission({
    cityId: String(ride.cityId),
    serviceType: ride.serviceType ?? 'bike',
    grossPaise: gross - boost - waiting,
  });
  return Math.max(0, gross - (commission.commissionPaise + (ride.fare?.platformFeePaise ?? 0)));
}

/**
 * Post ride money: append-only ledger + wallet dues/earnings. Cash → pilot owes commission.
 *
 * Safe to call any number of times, including two calls at the same instant:
 *  1. The unique claim `settle:<rideId>` is inserted FIRST. Only its owner settles; a second caller sees the
 *     claim and returns. (A claim left "in progress" by a crashed call is taken over after 60 s.)
 *  2. The wallet is updated with ONE atomic `$inc`, conditioned on this ride not being in the wallet's
 *     `settledRides`, so even a takeover can never credit the same ride twice.
 *  3. Ledger rows carry unique idempotency keys, so a re-run only fills in what is missing.
 */
export async function settleRideCompletion(rideId: string) {
  const ride = await Ride.findById(rideId);
  if (!ride?.pilotId) return null;
  const key = `settle:${rideId}`;
  const summary = () => ({
    grossPaise: (ride.fareTotalPaise ?? ride.fare?.totalPaise ?? 0) - cancelDuesOf(ride) + discountOf(ride),
    netPaise: ride.pilotNetPaise ?? 0,
    commissionPaise: ride.commissionPaise ?? 0,
  });

  try {
    await SettlementClaim.create({ key, rideId, startedAt: new Date() });
  } catch (e: unknown) {
    if (!(e && typeof e === 'object' && (e as { code?: number }).code === 11000)) throw e;
    const claim = await SettlementClaim.findOne({ key }).lean();
    if (claim?.doneAt) return summary(); // already settled
    const stale = new Date(Date.now() - 60_000);
    const took = await SettlementClaim.findOneAndUpdate(
      { key, doneAt: { $exists: false }, startedAt: { $lt: stale } },
      { $set: { startedAt: new Date() } },
    );
    if (!took) return summary(); // another call is settling right now
  }

  // What the rider paid + what Prila absorbed (coupon). Pilot pay and commission use this PRE-discount fare.
  // A trip flagged as suspicious (fake / zero movement) gets NO coupon subsidy from Prila: pilot pay is on what the rider paid.
  const discountPaise = ride.suspiciousTrip ? 0 : discountOf(ride);
  // Earlier late-cancel fees collected with this trip belong to Prila: they are no part of the trip's own fare.
  const cancelDuesPaise = cancelDuesOf(ride);
  const riderPaidPaise = (ride.fareTotalPaise ?? ride.fare?.totalPaise ?? 0) - cancelDuesPaise;
  const grossPaise = riderPaidPaise + discountPaise;
  const cityId = String(ride.cityId);
  // A rider's fare boost goes to the pilot in full: commission is taken on the fare WITHOUT it.
  const boostPaise = Math.min(ride.boostPaise ?? 0, grossPaise);
  // Pickup waiting is paid to the pilot in full as well: it sits inside fareTotalPaise (so inside gross) but not in the commission base.
  const waitingPaise = Math.min(Math.max(0, ride.fare?.waitingPaise ?? 0), grossPaise - boostPaise);
  const commission = await resolveCommission({
    cityId,
    serviceType: ride.serviceType ?? 'bike',
    grossPaise: grossPaise - boostPaise - waitingPaise,
  });
  const platformFeePaise = ride.fare?.platformFeePaise ?? 0;
  const totalPlatform = commission.commissionPaise + platformFeePaise;
  const netPaise = Math.max(0, grossPaise - totalPlatform);

  await ensureWallet(String(ride.pilotId));
  // Cash: the pilot holds what the rider paid (gross - discount) and is owed `netPaise`, so the dues are
  // totalPlatform - discount. If the discount is bigger than Prila's cut, Prila owes the pilot the difference:
  // it is credited to the withdrawable balance instead of going negative on dues.
  // Cancel fees sit in the same cash, so the pilot owes them on top.
  const cashDuesPaise = totalPlatform - discountPaise + cancelDuesPaise;
  const inc: Record<string, number> = {
    lifetimeGrossPaise: grossPaise,
    lifetimeNetPaise: netPaise,
    lifetimeCommissionPaise: totalPlatform,
    lifetimeTrips: 1,
  };
  // Cash the pilot reported as NOT collected: the commission is NOT skipped, it is held as a disputed liability
  // against the pilot until an admin resolves the payment issue (collected -> dues, waived -> cleared).
  let disputedPaise = 0;
  // Online ride whose payment is not verified server-side: the net is held as a receivable, never withdrawable.
  let pendingPaise = 0;
  if (ride.paymentMethod === 'cash') {
    if (ride.paymentStatus === 'paid') {
      // Pilot holds cash; owes platform cut.
      if (cashDuesPaise >= 0) inc.duesPaise = cashDuesPaise;
      else inc.balancePaise = -cashDuesPaise;
    } else if (cashDuesPaise > 0) {
      disputedPaise = cashDuesPaise;
      inc.disputedDuesPaise = disputedPaise;
    }
  } else if (ride.paymentStatus === 'paid') {
    // Online AND verified paid: net lands in withdrawable balance
    inc.balancePaise = netPaise;
  } else {
    // Nothing in this system can verify an online payment yet: never create withdrawable balance from it.
    pendingPaise = netPaise;
    if (pendingPaise > 0) inc.pendingBalancePaise = pendingPaise;
  }
  const credited = await PilotWallet.findOneAndUpdate(
    { pilotId: ride.pilotId, settledRides: { $ne: rideId } },
    { $inc: inc, $push: { settledRides: { $each: [rideId], $slice: -500 } } },
    { returnDocument: 'after' },
  );
  const wallet = credited ?? (await PilotWallet.findOne({ pilotId: ride.pilotId }));

  await appendLedger({
    type: 'ride_gross',
    party: 'pilot',
    amountPaise: grossPaise,
    pilotId: String(ride.pilotId),
    riderId: String(ride.riderId),
    rideId,
    idempotencyKey: `${key}:gross`,
    meta: { paymentMethod: ride.paymentMethod, ...(discountPaise > 0 ? { riderPaidPaise, discountPaise } : {}) },
  });
  if (disputedPaise > 0) {
    await appendLedger({
      type: 'disputed_dues',
      party: 'pilot',
      amountPaise: disputedPaise,
      pilotId: String(ride.pilotId),
      riderId: String(ride.riderId),
      rideId,
      idempotencyKey: `${key}:disputed`,
      status: 'disputed',
      meta: { reason: ride.paymentIssue?.code ?? 'cash_not_collected' },
      note: 'Cash reported not collected; platform dues held as disputed until ops resolves it',
    });
  }
  if (discountPaise > 0) {
    await appendLedger({
      type: 'coupon_subsidy',
      party: 'platform',
      amountPaise: -discountPaise,
      pilotId: String(ride.pilotId),
      riderId: String(ride.riderId),
      rideId,
      idempotencyKey: `${key}:coupon`,
      meta: { couponCode: ride.couponCode ?? ride.fare?.couponCode ?? null },
      note: 'Discount absorbed by Prila; pilot paid on the pre-discount fare',
    });
  }
  if (cancelDuesPaise > 0) {
    if (ride.paymentStatus === 'paid') await recordCancelDuesPaid(ride);
    else if (ride.paymentMethod === 'cash' && disputedPaise === 0) await releaseCancelDues(ride.riderId, rideId); // no dispute to settle later
  }
  await appendLedger({
    type: 'platform_commission',
    party: 'platform',
    amountPaise: totalPlatform,
    pilotId: String(ride.pilotId),
    rideId,
    idempotencyKey: `${key}:commission`,
    meta: { mode: commission.mode, value: commission.value, platformFeePaise },
  });
  await appendLedger({
    type: 'pilot_net',
    party: 'pilot',
    amountPaise: netPaise,
    pilotId: String(ride.pilotId),
    rideId,
    idempotencyKey: key,
    balanceAfterPaise: wallet?.balancePaise,
    duesAfterPaise: wallet?.duesPaise,
    status: pendingPaise > 0 ? 'pending' : disputedPaise > 0 ? 'disputed' : 'posted',
    meta: { cash: ride.paymentMethod === 'cash', paymentStatus: ride.paymentStatus },
    note:
      ride.paymentMethod === 'cash'
        ? disputedPaise > 0 || ride.paymentStatus !== 'paid'
          ? 'Cash not collected; nothing credited, commission held as disputed dues'
          : 'Cash collected by pilot; commission added to dues'
        : pendingPaise > 0
          ? 'Online payment not verified; net held as pending, not withdrawable'
          : 'Net credited to wallet',
  });

  // Guarded on "not settled yet" so a re-run (takeover) cannot add the platform revenue a second time.
  await Ride.updateOne(
    { _id: rideId, pilotNetPaise: null },
    {
      $set: {
        // Prila's cut (commission + platform fee) minus the discount it absorbed. Set, not added: rides booked before
        // 2026-12-31 already carry the platform fee here, which used to be counted twice.
        platformRevenuePaise: totalPlatform - discountPaise,
        pilotNetPaise: netPaise,
        commissionPaise: totalPlatform,
        commissionMode: commission.mode,
      },
    },
  );
  await SettlementClaim.updateOne({ key }, { $set: { doneAt: new Date() } });

  void checkIncentives(String(ride.pilotId), cityId, ride.completedAt ?? undefined);
  return { grossPaise, netPaise, commissionPaise: totalPlatform };
}

/** The rider paid their earlier late-cancel fees with this ride. Idempotent. */
async function recordCancelDuesPaid(ride: {
  _id: Types.ObjectId;
  riderId: Types.ObjectId;
  pilotId?: Types.ObjectId | null;
  fare?: { cancelDuesPaise?: number | null } | null;
}) {
  const rideId = String(ride._id);
  await appendLedger({
    type: 'cancellation_fee',
    party: 'platform',
    amountPaise: cancelDuesOf(ride),
    riderId: String(ride.riderId),
    rideId,
    idempotencyKey: `settle:${rideId}:cancel_dues`,
    // Not in `pilotId`: the pilot app lists every row with the pilot's id and would show this one as earnings.
    meta: { collectedByPilotId: ride.pilotId ? String(ride.pilotId) : null },
    note: 'Earlier cancellation fee, paid by the rider with this trip',
  });
  await markCancelDuesCollected(ride.riderId, rideId);
}

const disputeMarkers = (rideId: string) => [`dispute:${rideId}`, `dispute:${rideId}:collected`, `dispute:${rideId}:waived`];

/**
 * The commission held (or already moved) for a cash ride reported "not collected", or null. `amountPaise` is what
 * resolveDisputedDues returns for this ride, so the admin panel can show it before anyone confirms. `movedAs` is the
 * outcome the money already moved with ('unknown' on rows from before the outcome was kept).
 */
async function disputeOf(rideId: string, pilotId: string | Types.ObjectId) {
  // Make sure the settlement ran (it records the disputed amount); idempotent.
  await settleRideCompletion(rideId);
  const entry = await LedgerEntry.findOne({ idempotencyKey: `settle:${rideId}:disputed` }).lean();
  if (!entry || entry.amountPaise <= 0) return null;
  const wallet = await PilotWallet.findOne({ pilotId }).select('+settledRides').lean();
  const markers = disputeMarkers(rideId);
  const marker = wallet?.settledRides?.find((m) => markers.includes(m));
  if (marker || entry.status === 'resolved') {
    const row = await LedgerEntry.findOne({ idempotencyKey: `dispute_resolution:${rideId}` }).select('meta').lean();
    const movedAs =
      marker === markers[1] ? 'collected' : marker === markers[2] ? 'waived' : (row?.meta as { outcome?: 'collected' | 'waived' } | undefined)?.outcome;
    return { entry, amountPaise: entry.amountPaise, movedAs: movedAs ?? ('unknown' as const) };
  }
  if ((wallet?.disputedDuesPaise ?? 0) < entry.amountPaise) return null; // not held
  return { entry, amountPaise: entry.amountPaise, movedAs: null };
}

/** What resolving this ride's open payment issue would move (paise), 0 when nothing is held. Admin ride detail. */
export async function getDisputedPaise(rideId: string, pilotId: string | null): Promise<number> {
  return pilotId ? ((await disputeOf(rideId, pilotId))?.amountPaise ?? 0) : 0;
}

/**
 * Admin outcome for a cash ride the pilot reported as "not collected" (see settleRideCompletion):
 *  - 'collected': ops confirmed the money was paid -> the disputed commission becomes real `duesPaise` the pilot owes.
 *  - 'waived': ops accepted the refusal -> the disputed liability is cleared (audited, no dues).
 * Idempotent: the wallet move is conditioned on a per-ride marker, which also keeps the OUTCOME, and on the disputed
 * amount still being there. Returns the paise moved for the ride, by this call or an earlier one (0 if nothing was
 * disputed). Throws 409 PAYMENT_ISSUE_CONFLICT if the money already moved with the other outcome.
 */
export async function resolveDisputedDues(actor: string, rideId: string, outcome: 'collected' | 'waived', note?: string): Promise<number> {
  const ride = await Ride.findById(rideId).select('pilotId riderId fare');
  if (!ride?.pilotId) return 0;
  let dispute = await disputeOf(rideId, ride.pilotId);
  if (!dispute) return 0;
  const amt = dispute.amountPaise;
  let wallet = null;
  if (!dispute.movedAs) {
    const inc: Record<string, number> = { disputedDuesPaise: -amt };
    if (outcome === 'collected') inc.duesPaise = amt;
    wallet = await PilotWallet.findOneAndUpdate(
      { pilotId: ride.pilotId, settledRides: { $nin: disputeMarkers(rideId) }, disputedDuesPaise: { $gte: amt } },
      { $inc: inc, $push: { settledRides: { $each: [`dispute:${rideId}:${outcome}`], $slice: -500 } } },
      { returnDocument: 'after' },
    );
    // A parallel call moved it first: see which way.
    if (!wallet) dispute = await disputeOf(rideId, ride.pilotId);
    if (!dispute) return 0;
    if (!wallet && !dispute.movedAs) throw new AppError('CONFLICT', 'The dues changed while settling. Try again.', 409);
  }
  if (!wallet && dispute.movedAs && dispute.movedAs !== 'unknown' && dispute.movedAs !== outcome) {
    throw new AppError(
      'PAYMENT_ISSUE_CONFLICT',
      `This payment issue was already settled as "${dispute.movedAs}". Refresh the ride before doing anything else.`,
      409,
      { outcome: dispute.movedAs },
    );
  }
  await appendLedger({
    type: 'dues_dispute_resolution',
    party: 'platform',
    amountPaise: amt,
    pilotId: String(ride.pilotId),
    riderId: String(ride.riderId),
    rideId,
    idempotencyKey: `dispute_resolution:${rideId}`,
    ...(wallet ? { duesAfterPaise: wallet.duesPaise } : {}),
    status: 'resolved',
    meta: { outcome, actor },
    note: note ?? (outcome === 'collected' ? 'Disputed cash confirmed collected: commission added to dues' : 'Disputed cash waived by ops'),
  });
  if (cancelDuesOf(ride) > 0) {
    if (outcome === 'collected') await recordCancelDuesPaid(ride);
    else await releaseCancelDues(ride.riderId, rideId); // not paid: the fee is due again
  }
  // Last: 'resolved' on the held row means the resolution row above exists.
  await LedgerEntry.updateOne({ _id: dispute.entry._id }, { $set: { status: 'resolved' } });
  return amt;
}

/**
 * Daily trip bonuses for the IST day the trip was COMPLETED on (`completedAt` of the trip being settled). Never by
 * `updatedAt`: a rating or an admin edit touches that, which used to move old trips into today and pay the bonus again.
 */
export async function checkIncentives(pilotId: string, cityId: string, completedAt = new Date()) {
  const rules = await IncentiveRule.find({ enabled: true }).lean();
  if (!rules.length) return;

  const ymd = completedAt.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const { from, to } = istDayBounds(ymd, ymd);
  const todays = await Ride.find({
    pilotId,
    status: { $in: ['completed', 'paid'] },
    completedAt: { $gte: from, $lte: to },
    suspiciousTrip: { $ne: true }, // fake / zero-movement trips never count toward incentives
  })
    .select('riderId distanceM actualDistanceMeters fareTotalPaise fare.cancelDuesPaise completedAt')
    .sort({ completedAt: 1, _id: 1 }) // stable: which trip is "the extra one" must not depend on insert timing
    .lean();

  for (const rule of rules) {
    if (rule.cityId && String(rule.cityId) !== cityId) continue;
    if (rule.trigger !== 'trips_per_day') continue;
    const tripsToday = await countEligibleTrips(todays, pilotId, ymd, rule);
    if (tripsToday < (rule.threshold ?? 10)) continue;
    const idem = `incentive:${rule.code}:${pilotId}:${ymd}`;
    const exists = await LedgerEntry.findOne({ idempotencyKey: idem });
    if (exists) continue;
    await creditIncentive(pilotId, rule.amountPaise, idem, rule.code, rule.title);
  }
}

export const INCENTIVE_DEFAULTS = { minDistanceMeters: 500, minFarePaise: 1500, maxTripsPerPairPerDay: 2 } as const;

type CountedRide = {
  _id: Types.ObjectId;
  riderId: Types.ObjectId;
  distanceM?: number | null;
  actualDistanceMeters?: number | null;
  fareTotalPaise?: number | null;
  fare?: { cancelDuesPaise?: number | null } | null;
};

/**
 * How many of today's completed trips count toward a trips_per_day rule: too-short / too-cheap trips are
 * ignored, and each (rider, pilot) pair counts at most maxTripsPerPairPerDay. A trip beyond the pair cap is
 * flagged for review but never touches the trip itself or the pilot's pay.
 */
async function countEligibleTrips(
  rides: CountedRide[],
  pilotId: string,
  ymd: string,
  rule: { minDistanceMeters?: number | null; minFarePaise?: number | null; maxTripsPerPairPerDay?: number | null },
): Promise<number> {
  const minDistance = rule.minDistanceMeters ?? INCENTIVE_DEFAULTS.minDistanceMeters;
  const minFare = rule.minFarePaise ?? INCENTIVE_DEFAULTS.minFarePaise;
  const pairCap = rule.maxTripsPerPairPerDay ?? INCENTIVE_DEFAULTS.maxTripsPerPairPerDay;
  const perPair = new Map<string, number>();
  let counted = 0;
  for (const r of rides) {
    const distance = r.actualDistanceMeters ?? r.distanceM ?? 0;
    if (distance < minDistance) continue;
    if ((r.fareTotalPaise ?? 0) - cancelDuesOf(r) < minFare) continue;
    const pair = String(r.riderId);
    const n = (perPair.get(pair) ?? 0) + 1;
    perPair.set(pair, n);
    if (n > pairCap) {
      await recordFlag({
        type: 'REPEAT_PAIR_CAP',
        riderId: r.riderId,
        pilotId,
        rideId: r._id,
        details: { tripsThatDay: n, cap: pairCap, day: ymd },
        dedupeKey: `repeat_pair:${String(r._id)}`,
      });
      continue;
    }
    counted += 1;
  }
  return counted;
}

export async function creditIncentive(
  pilotId: string,
  amountPaise: number,
  idempotencyKey: string,
  code: string,
  title?: string,
) {
  // ONE atomic `$inc`, conditioned on this idempotency key not being in the wallet's marker list: N parallel calls
  // with the same key credit exactly once, and nothing is ever read-modified-saved (no lost updates).
  const marker = `incentive:${idempotencyKey}`;
  await ensureWallet(pilotId); // race-safe create; the credit below is then a plain conditional update (no upsert race)
  const credited: { balancePaise?: number } | null = await PilotWallet.findOneAndUpdate(
    { pilotId, settledRides: { $ne: marker } },
    { $inc: { balancePaise: amountPaise }, $push: { settledRides: { $each: [marker], $slice: -500 } } },
    { returnDocument: 'after' },
  );
  await appendLedger({
    type: 'incentive',
    party: 'pilot',
    amountPaise,
    pilotId,
    idempotencyKey,
    ...(credited ? { balanceAfterPaise: credited.balancePaise } : {}),
    meta: { code, title },
    note: title ?? code,
  });
  return !!credited;
}

/**
 * Referral reward for the REFERRER pilot. Safe to call any number of times: the wallet is only incremented if the
 * marker `referral:<recordId>` is not yet in its `settledRides` (one atomic update), and the ledger row has a
 * unique idempotency key. Returns true when this call credited the wallet.
 */
export async function creditReferralReward(pilotId: string, recordId: string, amountPaise: number): Promise<boolean> {
  const key = `referral:${recordId}`;
  let credited = false;
  try {
    const w = await PilotWallet.findOneAndUpdate(
      { pilotId, settledRides: { $ne: key } },
      { $inc: { balancePaise: amountPaise }, $push: { settledRides: { $each: [key], $slice: -500 } } },
      { upsert: true, returnDocument: 'after' },
    );
    credited = !!w;
  } catch (e: unknown) {
    // Wallet exists and already holds the marker: this reward was credited before.
    if (!(e && typeof e === 'object' && (e as { code?: number }).code === 11000)) throw e;
  }
  await appendLedger({
    type: 'incentive',
    party: 'pilot',
    amountPaise,
    pilotId,
    idempotencyKey: key,
    meta: { code: 'REFERRAL', recordId },
    note: 'Referral reward',
  });
  return credited;
}

export async function getWallet(pilotId: string) {
  // Never blocks reading the wallet: what is left undone is picked up by the next read.
  await finishStoppedPayouts(pilotId).catch((err: unknown) => log().error({ err, pilotId }, 'could not finish a stopped payout'));
  const wallet = await ensureWallet(pilotId);
  return {
    balancePaise: wallet.balancePaise,
    duesPaise: wallet.duesPaise,
    /** Commission on cash rides reported "not collected", under ops review. Counts toward the dues cap. */
    disputedDuesPaise: wallet.disputedDuesPaise ?? 0,
    /** Online-ride net not yet verified as paid. Never withdrawable. */
    pendingBalancePaise: wallet.pendingBalancePaise ?? 0,
    maxCashDuesPaise: (await getQualityConfig()).maxCashDuesPaise,
    lifetimeGrossPaise: wallet.lifetimeGrossPaise,
    lifetimeNetPaise: wallet.lifetimeNetPaise,
    lifetimeCommissionPaise: wallet.lifetimeCommissionPaise,
    lifetimeTrips: wallet.lifetimeTrips,
  };
}

export async function getEarnings(pilotId: string, range: 'today' | 'week' | 'month') {
  const now = new Date();
  const istYmd = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  let fromYmd = istYmd;
  let toYmd = istYmd;

  if (range === 'week') {
    const d = new Date(`${istYmd}T12:00:00+05:30`);
    d.setDate(d.getDate() - 6);
    fromYmd = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  } else if (range === 'month') {
    const d = new Date(`${istYmd}T12:00:00+05:30`);
    d.setDate(d.getDate() - 29);
    fromYmd = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  }

  const { from, to } = istDayBounds(fromYmd, toYmd);
  const entries = await LedgerEntry.find({
    pilotId,
    type: 'pilot_net',
    createdAt: { $gte: from, $lte: to },
  })
    .sort({ createdAt: 1 })
    .lean();

  const trips = entries.length;
  const netPaise = entries.reduce((s, e) => s + (e.amountPaise ?? 0), 0);
  const commissions = await LedgerEntry.find({
    pilotId,
    type: 'platform_commission',
    createdAt: { $gte: from, $lte: to },
  }).lean();
  const commissionPaise = commissions.reduce((s, e) => s + (e.amountPaise ?? 0), 0);
  const grossPaise = netPaise + commissionPaise;

  // Chart buckets by IST day
  const chartMap = new Map<string, number>();
  for (const e of entries) {
    const day = new Date(e.createdAt!).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    chartMap.set(day, (chartMap.get(day) ?? 0) + (e.amountPaise ?? 0));
  }
  const chart = [...chartMap.entries()].map(([day, amountPaise]) => ({ day, amountPaise }));

  const transactions = await LedgerEntry.find({
    pilotId,
    createdAt: { $gte: from, $lte: to },
  })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();

  return {
    range,
    from: fromYmd,
    to: toYmd,
    trips,
    grossPaise,
    commissionPaise,
    netPaise,
    chart,
    transactions: transactions.map((t) => ({
      id: String(t._id),
      type: t.type,
      amountPaise: t.amountPaise,
      note: t.note,
      rideId: t.rideId ? String(t.rideId) : null,
      at: t.createdAt,
      meta: t.meta,
    })),
  };
}

export async function getLedgerPage(pilotId: string, page: number, limit: number) {
  const [items, total] = await Promise.all([
    LedgerEntry.find({ pilotId })
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    LedgerEntry.countDocuments({ pilotId }),
  ]);
  return {
    items: items.map((t) => ({
      id: String(t._id),
      type: t.type,
      amountPaise: t.amountPaise,
      note: t.note,
      rideId: t.rideId ? String(t.rideId) : null,
      at: t.createdAt,
    })),
    page,
    limit,
    total,
  };
}

/** Same strict UPI format as the KYC payout form (kyc/payout.ts). */
const UPI_RE = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/;

/**
 * Payout request. The destination is NEVER taken from the request: money is paid to the pilot's saved KYC payout
 * destination (UPI id or bank account), snapshotted onto the request (account numbers are never copied, only last 4).
 *
 * Dues rule (choice): cash dues + disputed dues are netted against the wallet. A payout may only take
 * `balance - dues`; asking for more is rejected with DUES_OUTSTANDING. The admin "pay" step re-checks the same rule.
 */
export async function requestPayout(pilotId: string, amountPaise: number) {
  if (!Number.isInteger(amountPaise) || amountPaise <= 0) throw new AppError('VALIDATION_ERROR', 'Invalid amount', 400);
  const saved = await Pilot.findById(pilotId).select('payout').lean();
  const dest = saved?.payout;
  const destOk =
    dest?.method === 'upi' ? !!dest.upiId && UPI_RE.test(dest.upiId) : dest?.method === 'bank' ? !!dest.accountEnc && !!dest.ifsc : false;
  if (!destOk) {
    throw new AppError('PAYOUT_DESTINATION_MISSING', 'Add your UPI ID or bank account before requesting a payout.', 400);
  }
  // Before the balance: an open payout may already have been debited (a stopped "pay"), and "not enough balance" would mislead.
  const pending = await PayoutRequest.findOne({
    pilotId,
    status: { $in: ['requested', 'approved'] },
  });
  if (pending) throw new AppError('PAYOUT_PENDING', 'You already have a pending payout', 409);
  const wallet = await ensureWallet(pilotId);
  if (amountPaise > wallet.balancePaise) {
    throw new AppError('INSUFFICIENT_BALANCE', 'Not enough wallet balance', 400);
  }
  const outstanding = (wallet.duesPaise ?? 0) + (wallet.disputedDuesPaise ?? 0);
  if (outstanding > 0 && amountPaise > wallet.balancePaise - outstanding) {
    throw new AppError('DUES_OUTSTANDING', `Clear your platform dues (₹${(outstanding / 100).toFixed(2)}) before withdrawing.`, 400, {
      duesPaise: wallet.duesPaise ?? 0,
      disputedDuesPaise: wallet.disputedDuesPaise ?? 0,
      maxPayoutPaise: Math.max(0, wallet.balancePaise - outstanding),
    });
  }

  let payout;
  try {
    payout = await PayoutRequest.create({
      pilotId,
      amountPaise,
      method: dest!.method ?? 'upi',
      ...(dest!.method === 'upi'
        ? { upiId: dest!.upiId, holderName: dest!.holderName ?? undefined }
        : { holderName: dest!.holderName ?? undefined, accountLast4: dest!.accountLast4 ?? undefined, ifsc: dest!.ifsc ?? undefined }),
      status: 'requested',
      isOpen: true,
    });
  } catch (e: unknown) {
    // Parallel request: the partial unique index (one open payout per pilot) rejected the second one.
    if (e && typeof e === 'object' && (e as { code?: number }).code === 11000) {
      throw new AppError('PAYOUT_PENDING', 'You already have a pending payout', 409);
    }
    throw e;
  }
  return serializePayout(payout);
}

export async function listPilotPayouts(pilotId: string, page: number, limit: number) {
  const [items, total] = await Promise.all([
    PayoutRequest.find({ pilotId })
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    PayoutRequest.countDocuments({ pilotId }),
  ]);
  return { items: items.map(serializePayout), page, limit, total };
}

export async function listAdminPayouts(status: string | undefined, page: number, limit: number) {
  const filter = (
    status ? { status: status as 'requested' | 'approved' | 'paid' | 'rejected' } : {}
  ) as Record<string, unknown>;
  const [items, total] = await Promise.all([
    PayoutRequest.find(filter as never)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    PayoutRequest.countDocuments(filter as never),
  ]);
  return { items: items.map((p) => serializeAdminPayout(p as InstanceType<typeof PayoutRequest>)), page, limit, total };
}

type PayoutDoc = InstanceType<typeof PayoutRequest>;

/**
 * Takes the payout amount out of the wallet at most once EVER: the balance check, the decrement and the marker
 * (`payoutDebits`) are one update. Returns the balance after it, or undefined when an earlier call (one that stopped
 * before closing the payout) already took the money: then the balance is not checked again, the money has left.
 */
async function debitForPayout(payout: PayoutDoc): Promise<number | undefined> {
  const pilotId = String(payout.pilotId);
  const payoutId = String(payout._id);
  await ensureWallet(pilotId);
  const wallet = await PilotWallet.findOneAndUpdate(
    {
      pilotId,
      'payoutDebits.payoutId': { $ne: payoutId },
      // The balance must also still cover the pilot's platform dues after this payout (dues grow after the request).
      $expr: {
        $gte: [
          '$balancePaise',
          { $add: [payout.amountPaise, { $ifNull: ['$duesPaise', 0] }, { $ifNull: ['$disputedDuesPaise', 0] }] },
        ],
      },
    },
    { $inc: { balancePaise: -payout.amountPaise }, $push: { payoutDebits: { payoutId, state: 'debited' } } },
    { returnDocument: 'after' },
  );
  if (wallet) return wallet.balancePaise;
  // `void` (rejected meanwhile) passes too: closing the payout then fails, which is what decides pay against reject.
  if (await PilotWallet.exists({ pilotId, 'payoutDebits.payoutId': payoutId })) return undefined;
  throw new AppError('INSUFFICIENT_BALANCE', 'Pilot balance too low after platform dues', 400);
}

/**
 * Only for a REJECTED payout: gives back its debit, if there is one. The refund and the marker change are one update,
 * so it happens once however many calls get here. With no debit it leaves a `void` marker, so a slow "pay" that read
 * the payout before the rejection can not take the money any more.
 */
async function voidPayoutDebit(payout: PayoutDoc): Promise<void> {
  const pilotId = String(payout.pilotId);
  const payoutId = String(payout._id);
  const refund = () =>
    PilotWallet.updateOne(
      { pilotId, payoutDebits: { $elemMatch: { payoutId, state: 'debited' } } },
      { $inc: { balancePaise: payout.amountPaise }, $set: { 'payoutDebits.$.state': 'void' } },
    );
  if ((await refund()).modifiedCount) return;
  const blocked = await PilotWallet.updateOne(
    { pilotId, 'payoutDebits.payoutId': { $ne: payoutId } },
    { $push: { payoutDebits: { payoutId, state: 'void' } } },
  );
  if (!blocked.modifiedCount) await refund(); // already void, or debited between the two updates
}

/**
 * Pays or rejects: the one conditional update that decides who wins when two admins act on the same payout.
 * Null = someone else closed it. `requested` is tried first because a payout only moves requested -> approved.
 */
async function closePayout(payout: PayoutDoc, set: Record<string, unknown>): Promise<PayoutDoc | null> {
  // Approved before `approvedBy` existed: the approver is still in `processedBy`, which this update overwrites.
  const approver = payout.status === 'approved' && !payout.approvedBy && payout.processedBy ? { approvedBy: payout.processedBy } : {};
  for (const from of ['requested', 'approved'] as const) {
    const closed = await PayoutRequest.findOneAndUpdate(
      { _id: payout._id, status: from },
      { $set: { ...set, ...approver, isOpen: false, previousStatus: from } },
      { returnDocument: 'after' },
    );
    if (closed) return closed;
  }
  return null;
}

/**
 * Audit row that is written once per `key` (its `_id` is derived from the key), so a retry can add a missing row
 * without ever duplicating one. A failed write is thrown, like every other admin audit write. Returns the stored row.
 */
export async function auditOnce(key: string, row: { actor: string; action: string; key: string; before: object; after: object; meta: object; createdAt?: Date }) {
  const _id = new Types.ObjectId(createHash('sha256').update(key).digest('hex').slice(0, 24));
  try {
    return (await AdminAuditLog.create({ _id, ...row })).toObject();
  } catch (e: unknown) {
    if (!(e && typeof e === 'object' && (e as { code?: number }).code === 11000)) throw e;
    return (await AdminAuditLog.findById(_id).lean())!;
  }
}

/**
 * Everything that follows from the payout's status: refund (rejected), ledger row (paid) and audit rows. Never debits,
 * and every step happens once, so any later call can run it to complete what a crashed one left out. `live` = details
 * only the call that made the change knows. Rows of payouts closed before the audit trail existed are left alone.
 */
async function finishPayout(p: PayoutDoc, live?: { balanceAfterPaise?: number; adminNote?: string }): Promise<void> {
  const payoutId = String(p._id);
  const audit = (action: 'approve' | 'pay' | 'reject', actor: string, before: string, after: string, at: Date, extra: object) =>
    auditOnce(`payout.${action}:${payoutId}`, {
      actor,
      action: `payout.${action}`,
      key: 'payout',
      before: { status: before },
      after: { status: after },
      meta: { payoutId, pilotId: String(p.pilotId), amountPaise: p.amountPaise, ...extra },
      createdAt: at,
    });
  const adminNote = live ? live.adminNote : (p.adminNote ?? undefined);

  if (p.status === 'rejected') await voidPayoutDebit(p);
  if (p.status === 'paid') {
    await appendLedger({
      type: 'payout',
      party: 'pilot',
      amountPaise: -p.amountPaise,
      pilotId: String(p.pilotId),
      payoutId,
      idempotencyKey: `payout:${payoutId}`,
      ...(live?.balanceAfterPaise != null ? { balanceAfterPaise: live.balanceAfterPaise } : {}),
      note: 'Payout paid',
      createdAt: p.processedAt ?? undefined, // a row added late still belongs to the day it was paid
    });
  }
  if (p.approvedBy && p.approvedAt) {
    // Once closed, the note on the payout may be the payer's, not the approver's.
    await audit('approve', p.approvedBy, 'requested', 'approved', p.approvedAt, p.status === 'approved' && adminNote ? { adminNote } : {});
  }
  if (p.previousStatus && p.processedBy && p.processedAt && (p.status === 'paid' || p.status === 'rejected')) {
    await audit(p.status === 'paid' ? 'pay' : 'reject', p.processedBy, p.previousStatus, p.status, p.processedAt, {
      ...(adminNote ? { adminNote } : {}),
      ...(p.paymentRef ? { paymentRef: p.paymentRef } : {}),
    });
  }
  if (p.status === 'paid') {
    await PilotWallet.updateOne(
      { pilotId: p.pilotId, payoutDebits: { $elemMatch: { payoutId, state: 'debited' } } },
      { $set: { 'payoutDebits.$.state': 'settled' } },
    );
  }
}

/**
 * A payout call that died after the payout was closed but before its refund / rows were done leaves a `debited` marker
 * behind, and the panel no longer offers a button to retry it. Opening the wallet completes it. The minute of grace
 * leaves calls that are still running alone.
 */
async function finishStoppedPayouts(pilotId: string): Promise<void> {
  const wallet = await PilotWallet.findOne({ pilotId, 'payoutDebits.state': 'debited' }).select('+payoutDebits').lean();
  const ids = (wallet?.payoutDebits ?? []).filter((d) => d.state === 'debited').map((d) => d.payoutId);
  if (!ids.length) return;
  const stopped = await PayoutRequest.find({
    _id: { $in: ids },
    status: { $in: ['paid', 'rejected'] },
    processedAt: { $lt: new Date(Date.now() - 60_000) },
  });
  for (const p of stopped) await finishPayout(p);
}

function payoutHandledError(p: PayoutDoc | null): AppError {
  const message =
    p?.status === 'paid'
      ? `This payout was already marked paid${p.paymentRef ? ` (reference ${p.paymentRef})` : ''}. No money was moved again.`
      : p?.status === 'rejected'
        ? 'This payout was already rejected.'
        : 'This payout was already approved.';
  return new AppError('INVALID_STATE', message, 409);
}

/**
 * Admin approve / pay / reject. The payout's status decides the outcome (one conditional update each); the wallet
 * marker makes the money follow it exactly once. Pay = debit, then close; reject = close, then give back any debit.
 * Calling it again after a crash completes the first call; on a payout that is already handled it only fills in what
 * is missing (see finishPayout) and answers 409, so a repeat never reads as a second payment.
 */
export async function processPayout(
  actor: string,
  payoutId: string,
  action: 'approve' | 'pay' | 'reject',
  adminNote?: string,
  paymentRef?: string,
) {
  if (action === 'pay' && !paymentRef) throw new AppError('VALIDATION_ERROR', 'Enter the bank / UPI reference', 400);
  const payout = await PayoutRequest.findById(payoutId);
  if (!payout) throw new AppError('NOT_FOUND', 'Payout not found', 404);
  if (payout.status !== 'requested' && (action === 'approve' || payout.status !== 'approved')) {
    await finishPayout(payout);
    throw payoutHandledError(payout);
  }
  const now = new Date();

  if (action === 'approve') {
    const updated = await PayoutRequest.findOneAndUpdate(
      { _id: payoutId, status: 'requested' },
      { $set: { status: 'approved', adminNote, processedBy: actor, approvedBy: actor, approvedAt: now } },
      { returnDocument: 'after' },
    );
    if (!updated) throw payoutHandledError(await PayoutRequest.findById(payoutId));
    await finishPayout(updated, { adminNote });
    return serializeAdminPayout(updated);
  }

  if (action === 'reject') {
    const updated = await closePayout(payout, { status: 'rejected', adminNote, processedBy: actor, processedAt: now });
    if (!updated) throw payoutHandledError(await PayoutRequest.findById(payoutId));
    await finishPayout(updated, { adminNote });
    return serializeAdminPayout(updated);
  }

  const balanceAfterPaise = await debitForPayout(payout);
  const paid = await closePayout(payout, {
    status: 'paid',
    adminNote,
    processedBy: actor,
    processedAt: now,
    paidBy: actor,
    paidAt: now,
    paymentRef,
  });
  if (!paid) {
    // Closed by a parallel call. Paid: that `paid` stands on the one debit, whoever took it, so it stays.
    // Rejected: the debit goes back (once: the rejecting call may be doing the same).
    const other = await PayoutRequest.findById(payoutId);
    if (other?.status === 'rejected') await voidPayoutDebit(other);
    throw payoutHandledError(other);
  }
  await finishPayout(paid, { balanceAfterPaise, adminNote });
  void import('../push/notificationService.js').then((m) =>
    m.notifyEvent('PAYOUT_SETTLED', String(paid.pilotId), { amount: Math.round(paid.amountPaise / 100) }),
  );
  return serializeAdminPayout(paid);
}

/**
 * Admin records that the pilot paid (part of) their cash dues. One atomic `$inc`:
 *  - guarded on `duesPaise >= amt` so the balance can never go negative,
 *  - guarded on the request marker so a retry with the same `idempotencyKey` applies once (replays return the wallet).
 * Without a client key every call is its own request (random token), still atomic and never over-settles.
 */
export async function settleDues(actor: string, pilotId: string, amountPaise: number, note?: string, idempotencyKey?: string) {
  await ensureWallet(pilotId);
  const token = idempotencyKey?.trim() || randomUUID();
  const ledgerKey = `dues:${pilotId}:${token}`;
  const marker = `dues:${token}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await PilotWallet.findOne({ pilotId }).select('duesPaise');
    const amt = Math.min(amountPaise, current?.duesPaise ?? 0);
    if (amt <= 0) {
      // A replay of an already-applied request finds nothing left to settle: answer with the wallet, not an error.
      if (idempotencyKey && (await PilotWallet.exists({ pilotId, settledRides: marker }))) return getWallet(pilotId);
      throw new AppError('VALIDATION_ERROR', 'Nothing to settle', 400);
    }
    const updated = await PilotWallet.findOneAndUpdate(
      { pilotId, duesPaise: { $gte: amt }, settledRides: { $ne: marker } },
      { $inc: { duesPaise: -amt }, $push: { settledRides: { $each: [marker], $slice: -500 } } },
      { returnDocument: 'after' },
    );
    if (updated) {
      await appendLedger({
        type: 'dues_settlement',
        party: 'platform',
        amountPaise: amt,
        pilotId,
        idempotencyKey: ledgerKey,
        duesAfterPaise: updated.duesPaise,
        note: note ?? `Settled by ${actor}`,
        meta: { actor },
      });
      await AdminAuditLog.create({
        actor,
        action: 'pilot.dues_settle',
        key: 'pilot',
        before: { duesPaise: updated.duesPaise + amt },
        after: { duesPaise: updated.duesPaise },
        meta: { pilotId, amountPaise: amt, note: note ?? null },
      });
      return getWallet(pilotId);
    }
    // No match: either this request was already applied (replay) or the dues changed under us (retry).
    if (idempotencyKey && (await PilotWallet.exists({ pilotId, settledRides: marker }))) return getWallet(pilotId);
  }
  throw new AppError('CONFLICT', 'Dues changed while settling. Try again.', 409);
}

/**
 * Ratings of a pilot. `perRide: false` (the pilot's own app) gives totals only: with a ride id or a page of single ratings
 * the pilot could work out which rider rated them badly.
 */
export async function getPilotReviews(pilotId: string, page: number, limit: number, opts: { perRide: boolean }) {
  const filter = {
    pilotId: new Types.ObjectId(pilotId),
    pilotRating: { $gte: 1 },
    status: { $in: ['completed', 'paid'] as const },
  };
  const [recent, items, total, agg] = await Promise.all([
    Ride.find(filter as never).sort({ updatedAt: -1 }).limit(500).select('pilotRating pilotRatingTags').lean(),
    opts.perRide
      ? Ride.find(filter as never)
          .sort({ updatedAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .select('pilotRating pilotRatingTags serviceType')
          .lean()
      : [],
    Ride.countDocuments(filter as never),
    Ride.aggregate([
      { $match: filter },
      {
        $group: {
          _id: null,
          avg: { $avg: '$pilotRating' },
          count: { $sum: 1 },
        },
      },
    ]),
  ]);

  // Rolling window: the last 500 rated trips.
  const breakdown: Record<string, number> = { '5': 0, '4': 0, '3': 0, '2': 0, '1': 0 };
  const compliments: Record<string, number> = {};
  const positive = new Set(['polite', 'safe', 'on_time', 'clean_vehicle', 'knew_route']);
  for (const r of recent as Array<Record<string, unknown>>) {
    const star = String(Math.min(5, Math.max(1, Math.round(Number(r.pilotRating)))));
    breakdown[star] = (breakdown[star] ?? 0) + 1;
    for (const t of (r.pilotRatingTags as string[]) ?? []) {
      if (positive.has(t)) compliments[t] = (compliments[t] ?? 0) + 1;
    }
  }

  return {
    average: agg[0]?.avg ? Math.round(agg[0].avg * 10) / 10 : null,
    count: agg[0]?.count ?? 0,
    items: (items as Array<Record<string, unknown>>).map((r) => ({
      rideId: String(r._id),
      rating: r.pilotRating,
      tags: (r.pilotRatingTags as string[]) ?? [],
      serviceType: r.serviceType,
    })),
    breakdown,
    compliments,
    page,
    limit,
    total,
  };
}

export async function refreshPilotRating(pilotId: string) {
  const agg = await Ride.aggregate([
    {
      $match: {
        pilotId: new Types.ObjectId(pilotId),
        pilotRating: { $gte: 1 },
      },
    },
    { $group: { _id: null, avg: { $avg: '$pilotRating' }, count: { $sum: 1 } } },
  ]);
  const ratingAvg = agg[0]?.avg ? Math.round(agg[0].avg * 100) / 100 : undefined;
  const ratingCount = agg[0]?.count ?? 0;
  await Pilot.updateOne({ _id: pilotId }, { $set: { ratingAvg, ratingCount } });
  return { ratingAvg, ratingCount };
}

export async function getQualityConfig() {
  const doc = await ConfigSingleton.findOne({ key: 'pilot_quality' }).lean();
  const v = (doc?.value ?? {}) as Record<string, unknown>;
  return {
    minRatingToGoOnline: (v.minRatingToGoOnline as number) ?? 3.0,
    maxCancelRate7d: (v.maxCancelRate7d as number) ?? 0.5,
    minTripsForCancelRate: (v.minTripsForCancelRate as number) ?? 5,
    autoSuspendEnabled: v.autoSuspendEnabled === true,
    /** Cash dues (+ disputed dues) above this block going online / accepting rides. Default ₹300. */
    maxCashDuesPaise: typeof v.maxCashDuesPaise === 'number' ? (v.maxCashDuesPaise as number) : 30000,
  };
}

/** The single dues-cap rule: owed (cash + disputed) strictly above the cap is blocked. Shared by go-online/accept/dispatch. */
export function isOverDuesCap(owedPaise: number, maxCashDuesPaise: number): boolean {
  return owedPaise > maxCashDuesPaise;
}

/**
 * Batched (one Wallet query, no N+1) lookup used by dispatch candidate selection: returns the subset of `pilotIds`
 * whose unpaid dues are over the cap. Pilots with no wallet owe nothing. Ids that are not valid ObjectIds are ignored.
 */
export async function findPilotsOverDuesCap(pilotIds: string[]): Promise<Set<string>> {
  const valid = pilotIds.filter((id) => Types.ObjectId.isValid(id) && String(id).length === 24);
  if (!valid.length) return new Set();
  const [wallets, cfg] = await Promise.all([
    PilotWallet.find({ pilotId: { $in: valid } }).select('pilotId duesPaise disputedDuesPaise').lean(),
    getQualityConfig(),
  ]);
  const over = new Set<string>();
  for (const w of wallets) {
    if (isOverDuesCap((w.duesPaise ?? 0) + (w.disputedDuesPaise ?? 0), cfg.maxCashDuesPaise)) over.add(String(w.pilotId));
  }
  return over;
}

/** Blocks a pilot whose unpaid platform dues (cash + disputed) exceed the configured cap. */
export async function assertDuesWithinCap(pilotId: string) {
  const [cfg, wallet] = await Promise.all([getQualityConfig(), PilotWallet.findOne({ pilotId }).select('duesPaise disputedDuesPaise').lean()]);
  const owed = (wallet?.duesPaise ?? 0) + (wallet?.disputedDuesPaise ?? 0);
  if (isOverDuesCap(owed, cfg.maxCashDuesPaise)) {
    throw new AppError(
      'DUES_LIMIT_EXCEEDED',
      `Pay your platform dues of ₹${(owed / 100).toFixed(2)} to continue taking rides.`,
      403,
      { duesPaise: wallet?.duesPaise ?? 0, disputedDuesPaise: wallet?.disputedDuesPaise ?? 0, owedPaise: owed, maxCashDuesPaise: cfg.maxCashDuesPaise },
    );
  }
}

type QualityConfig = Awaited<ReturnType<typeof getQualityConfig>>;

/** Which admin quality limit this pilot is past (few ratings / trips never count), or null. */
async function qualityBreach(pilotId: string, pilot: { ratingAvg?: number | null; ratingCount?: number | null }, cfg: QualityConfig) {
  if ((pilot.ratingCount ?? 0) >= 5 && pilot.ratingAvg != null && pilot.ratingAvg < cfg.minRatingToGoOnline) {
    return { limit: 'rating' as const, message: `Rating too low (${pilot.ratingAvg}). Minimum ${cfg.minRatingToGoOnline}` };
  }
  if (cfg.maxCancelRate7d >= 1) return null; // 100% = limit off
  const { assigned, rate } = await computeCancelRate7d(pilotId);
  if (assigned < cfg.minTripsForCancelRate || rate <= cfg.maxCancelRate7d) return null;
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  return {
    limit: 'cancel_rate' as const,
    message: `You cancelled ${pct(rate)} of your trips in the last 7 days. The limit is ${pct(cfg.maxCancelRate7d)}. Please try again in a few days or contact support.`,
  };
}

/**
 * Admin "Auto-suspend" (off by default): suspends a pilot who is past a quality limit. Called after a pilot cancel and
 * after a new rating. Never in the middle of a ride: the go-online gate catches them afterwards. Never throws.
 */
export async function autoSuspendIfBelowLimits(app: FastifyInstance, pilotId: string): Promise<void> {
  try {
    const cfg = await getQualityConfig();
    if (!cfg.autoSuspendEnabled) return;
    const pilot = await Pilot.findOne({ _id: pilotId, status: 'active' }).select('ratingAvg ratingCount').lean();
    const breach = pilot && (await qualityBreach(pilotId, pilot, cfg));
    if (!breach || (await Ride.exists({ pilotId, status: { $in: ACTIVE_PILOT_STATUSES } }))) return;
    await suspendPilot('system', pilotId, `Automatic: ${breach.message}`, app);
    app.log.warn({ event: 'pilot_auto_suspended', pilotId, limit: breach.limit }, 'pilot suspended automatically');
  } catch (err) {
    app.log.error({ err, pilotId }, 'auto-suspend check failed');
  }
}

export async function assertPilotCanGoOnline(pilotId: string) {
  const pilot = await Pilot.findById(pilotId).lean();
  if (!pilot) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  if (pilot.status === 'suspended') {
    throw new AppError('ACCOUNT_SUSPENDED', pilot.suspendReason ?? 'Account suspended', 403);
  }
  if (pilot.safetyPaused) {
    throw new AppError('SAFETY_PAUSED', 'Account paused pending safety verification. Contact support.', 403);
  }
  const breach = await qualityBreach(pilotId, pilot, await getQualityConfig());
  // The app says "online" again when it resumes: a pilot already on a trip must be able to finish it.
  if (breach && !(breach.limit === 'cancel_rate' && (await Ride.exists({ pilotId, status: { $in: ACTIVE_PILOT_STATUSES } })))) {
    throw new AppError('QUALITY_GATE', breach.message, 403);
  }
  await assertDuesWithinCap(pilotId);
  return true;
}

/** Cancels that say nothing about the pilot: a man on a women-only ride, or the ride taken away by a suspension. */
const CANCELS_NOT_COUNTED = ['MALE_PASSENGER_ON_SHAKTHI', 'pilot_suspended'];

/**
 * Share of trips this pilot accepted in the last 7 days (IST) and then cancelled. After a pilot cancel the ride goes to
 * another pilot, so those are found in `pilotCancellations`, not by `pilotId`.
 */
export async function computeCancelRate7d(pilotId: string) {
  const toYmd = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const fromD = new Date(`${toYmd}T12:00:00+05:30`);
  fromD.setDate(fromD.getDate() - 6);
  const fromYmd = fromD.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const { from, to } = istDayBounds(fromYmd, toYmd);
  const kept = await Ride.countDocuments({
    pilotId,
    createdAt: { $gte: from, $lte: to },
    status: {
      $in: [
        'pilot_assigned',
        'pilot_arriving',
        'pilot_arrived',
        'in_progress',
        'completed',
        'paid',
        'cancelled_by_pilot',
        'cancelled_by_rider',
        'cancelled_by_system',
      ],
    },
  });
  const ended = await Ride.countDocuments({
    pilotId,
    status: 'cancelled_by_pilot',
    createdAt: { $gte: from, $lte: to },
  });
  const me = new Types.ObjectId(pilotId);
  const passedOn = await Ride.aggregate<{ n: number }>([
    { $match: { 'pilotCancellations.pilotId': me, 'pilotCancellations.at': { $gte: from } } },
    { $unwind: '$pilotCancellations' },
    {
      $match: {
        'pilotCancellations.pilotId': me,
        'pilotCancellations.at': { $gte: from, $lte: to },
        'pilotCancellations.reasonCode': { $nin: CANCELS_NOT_COUNTED },
      },
    },
    { $count: 'n' },
  ]);
  const cancelledByPilot = ended + (passedOn[0]?.n ?? 0);
  const assigned = kept + (passedOn[0]?.n ?? 0);
  const rate = assigned === 0 ? 0 : cancelledByPilot / assigned;
  return { assigned, cancelledByPilot, rate };
}

export async function listPilots(status: string | undefined, page: number, limit: number, shakti = false) {
  const filter: Record<string, unknown> = {};
  if (status) filter.status = status;
  if (shakti) {
    filter.gender = 'female';
    filter.shaktiOptIn = true;
  }
  const [items, total] = await Promise.all([
    Pilot.find(filter as never)
      .sort({ createdAt: -1, _id: -1 }) // `_id` breaks ties, so no pilot repeats or goes missing between pages
      .skip((page - 1) * limit)
      .limit(limit)
      .select(
        'phone name gender shaktiOptIn vehicleType vehicleNumber kycStatus online status suspendReason ratingAvg ratingCount createdAt',
      )
      .maxTimeMS(HEAVY_QUERY_MAX_MS)
      .lean(),
    Pilot.countDocuments(filter as never).maxTimeMS(HEAVY_QUERY_MAX_MS),
  ]);
  const liveOnline = await getLiveOnlinePilotIds();
  const ids = items.map((p) => p._id);
  const wallets = await PilotWallet.find({ pilotId: { $in: ids } }).lean();
  const walletByPilot = new Map(wallets.map((w) => [String(w.pilotId), w]));
  const rideCounts = await pilotRideCounts(ids);
  return {
    items: items.map((p) => {
      const w = walletByPilot.get(String(p._id));
      return {
        id: String(p._id),
        phone: p.phone,
        name: p.name,
        gender: p.gender && p.gender !== 'unspecified' ? p.gender : null,
        shakti: p.gender === 'female' && p.shaktiOptIn === true,
        vehicleType: p.vehicleType,
        vehicleNumber: p.vehicleNumber,
        kycStatus: p.kycStatus,
        online: liveOnline.has(String(p._id)),
        status: p.status,
        suspendReason: p.suspendReason,
        ratingAvg: p.ratingAvg,
        ratingCount: p.ratingCount ?? 0,
        duesPaise: w?.duesPaise ?? 0,
        rideCount: rideCounts.get(String(p._id)) ?? 0,
        balancePaise: w?.balancePaise ?? 0,
        lifetimeTrips: w?.lifetimeTrips ?? 0,
        createdAt: (p as { createdAt?: Date }).createdAt,
      };
    }),
    page,
    limit,
    total,
  };
}

type ReleasedRide = Awaited<ReturnType<typeof import('../rides/service.js').releaseRideOfSuspendedPilot>>;

async function pilotForSuspension(pilotId: string) {
  const pilot = Types.ObjectId.isValid(pilotId) ? await Pilot.findById(pilotId).select('status suspendReason phone').lean() : null;
  if (!pilot) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  return pilot;
}
type PilotForSuspension = Awaited<ReturnType<typeof pilotForSuspension>>;

/** By phone as well: a deleted pilot suspended before 2026-12-31 has status `suspended`. */
const isDeletedPilot = (p: PilotForSuspension) => p.status === 'deleted' || p.phone.startsWith('deleted:');

async function auditSuspension(
  actor: string,
  action: 'pilot.suspend' | 'pilot.unsuspend',
  pilotId: string,
  before: PilotForSuspension,
  after: Record<string, unknown>,
  meta: Record<string, unknown> = {},
) {
  await AdminAuditLog.create({
    actor,
    action,
    key: 'pilot',
    before: { status: before.status, suspendReason: before.suspendReason ?? null },
    after,
    meta: { pilotId, ...meta },
  });
}

export async function suspendPilot(
  actor: string,
  pilotId: string,
  reason: string,
  app?: FastifyInstance,
): Promise<{ id: string; status: string; reason: string; by: string; ride: ReleasedRide }> {
  const before = await pilotForSuspension(pilotId);
  if (isDeletedPilot(before)) {
    // Only the number can still be banned. The row stays deleted: lifting a suspension must never bring the account back.
    await banPilotPhone(pilotId);
    await auditSuspension(actor, 'pilot.suspend', pilotId, before, { status: 'deleted', numberBanned: true, suspendReason: reason });
    return { id: pilotId, status: 'deleted', reason, by: actor, ride: null };
  }
  const changed = await Pilot.updateOne(
    { _id: pilotId, phone: before.phone },
    {
      $set: {
        status: 'suspended',
        suspendReason: reason,
        suspendedAt: new Date(),
        online: false,
        idle: true,
      },
    },
  );
  if (!changed.matchedCount) return suspendPilot(actor, pilotId, reason, app); // deleted at this very moment
  await banPilotPhone(pilotId); // the number cannot start a clean account either
  const { markPilotOffline } = await import('../dispatch/index.js');
  markPilotOffline(pilotId);
  // Live sessions end now: no more token refreshes, and the access-token guard stops accepting this pilot.
  const { revokeAllRefreshTokens } = await import('../auth/service.js');
  await revokeAllRefreshTokens(pilotId);
  const { forgetAccountStatus } = await import('../../plugins/auth.js');
  forgetAccountStatus(pilotId);
  // Kick live sockets too, so a suspended pilot stops receiving offers / ride events immediately.
  if (app?.io) {
    const { disconnectUserSockets } = await import('../socket/index.js');
    disconnectUserSockets(app.io, 'pilot', pilotId);
  }
  // Last, and never a reason to report the suspension as failed: the rider they were serving gets another pilot.
  let ride: ReleasedRide = null;
  if (app) {
    try {
      const { releaseRideOfSuspendedPilot } = await import('../rides/service.js');
      ride = await releaseRideOfSuspendedPilot(app, actor, pilotId);
      if (ride) markPilotOffline(pilotId); // the live entry was kept for the trip that is over now
    } catch (err) {
      app.log.error({ err, pilotId }, 'pilot suspended, but the ride they hold could not be released: cancel it by hand');
    }
  }
  await auditSuspension(actor, 'pilot.suspend', pilotId, before, { status: 'suspended', suspendReason: reason }, ride ? { ride } : {});
  return { id: pilotId, status: 'suspended', reason, by: actor, ride };
}

export async function unsuspendPilot(actor: string, pilotId: string): Promise<{ id: string; status: string; by: string }> {
  const before = await pilotForSuspension(pilotId);
  // A deleted account stays deleted; only its number is allowed again.
  const status = isDeletedPilot(before) ? 'deleted' : 'active';
  const changed = await Pilot.updateOne(
    { _id: pilotId, phone: before.phone },
    { $set: { status }, $unset: { suspendReason: 1, suspendedAt: 1 } },
  );
  if (!changed.matchedCount) return unsuspendPilot(actor, pilotId); // deleted at this very moment
  await unbanPilotPhone(pilotId);
  const { forgetAccountStatus } = await import('../../plugins/auth.js');
  forgetAccountStatus(pilotId);
  await auditSuspension(actor, 'pilot.unsuspend', pilotId, before, { status });
  return { id: pilotId, status, by: actor };
}

/** Pilot-facing: no admin identities, no payment reference. Admins get serializeAdminPayout. */
function serializePayout(p: { toObject: () => Record<string, unknown> }) {
  const o = p.toObject();
  return {
    id: String(o._id),
    pilotId: String(o.pilotId),
    amountPaise: o.amountPaise as number,
    status: o.status as string,
    method: o.method as string | undefined,
    upiId: o.upiId as string | undefined,
    holderName: o.holderName as string | undefined,
    accountLast4: o.accountLast4 as string | undefined,
    ifsc: o.ifsc as string | undefined,
    note: o.note as string | undefined,
    adminNote: o.adminNote as string | undefined,
    processedAt: o.processedAt,
    createdAt: o.createdAt,
  };
}

/** Admin rows only. Fields that were never set (older payouts) are simply absent from the JSON. */
function serializeAdminPayout(p: PayoutDoc) {
  return {
    ...serializePayout(p),
    approvedBy: p.approvedBy ?? undefined,
    approvedAt: p.approvedAt ?? undefined,
    paidBy: p.paidBy ?? undefined,
    paidAt: p.paidAt ?? undefined,
    paymentRef: p.paymentRef ?? undefined,
  };
}
