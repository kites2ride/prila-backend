import { Types } from 'mongoose';
import { getLiveOnlinePilotIds } from '../dispatch/liveOnline.js';
import { AppError } from '../../lib/errors.js';
import { ConfigSingleton } from '../app/model.js';
import { Pilot } from '../auth/model.js';
import { Ride } from '../rides/model.js';
import { recordFlag } from '../fraud/service.js';
import { pilotRideCounts } from './pilotRideHistory.js';
import { istDayBounds } from '../admin/ist.js';
import { resolveCommission } from './commission.js';
import { IncentiveRule, LedgerEntry, PilotWallet, PayoutRequest, SettlementClaim } from './model.js';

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
  } | null;
}): Promise<number> {
  // Pilot pay is on the PRE-discount fare: Prila absorbs any coupon discount.
  const gross = (ride.fareTotalPaise ?? ride.fare?.totalPaise ?? 0) + discountOf(ride);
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
    grossPaise: (ride.fareTotalPaise ?? ride.fare?.totalPaise ?? 0) + discountOf(ride),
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
  const discountPaise = discountOf(ride);
  const riderPaidPaise = ride.fareTotalPaise ?? ride.fare?.totalPaise ?? 0;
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
  const cashDuesPaise = totalPlatform - discountPaise;
  const inc: Record<string, number> = {
    lifetimeGrossPaise: grossPaise,
    lifetimeNetPaise: netPaise,
    lifetimeCommissionPaise: totalPlatform,
    lifetimeTrips: 1,
  };
  if (ride.paymentMethod === 'cash') {
    // Pilot holds cash; owes platform cut. If the cash was NOT collected (e.g. parcel
    // receiver refused), the pilot holds nothing, so no dues — ops follow up with the sender.
    if (ride.paymentStatus === 'paid') {
      if (cashDuesPaise >= 0) inc.duesPaise = cashDuesPaise;
      else inc.balancePaise = -cashDuesPaise;
    }
  } else {
    // Online: net lands in withdrawable balance
    inc.balancePaise = netPaise;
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
    meta: { cash: ride.paymentMethod === 'cash' },
    note: ride.paymentMethod === 'cash' ? 'Cash collected by pilot; commission added to dues' : 'Net credited to wallet',
  });

  // Guarded on "not settled yet" so a re-run (takeover) cannot add the platform revenue a second time.
  await Ride.updateOne(
    { _id: rideId, pilotNetPaise: null },
    {
      $set: {
        // Prila's real revenue on a coupon ride is its cut minus the discount it absorbed.
        platformRevenuePaise: (ride.platformRevenuePaise ?? 0) + totalPlatform - discountPaise,
        pilotNetPaise: netPaise,
        commissionPaise: totalPlatform,
        commissionMode: commission.mode,
      },
    },
  );
  await SettlementClaim.updateOne({ key }, { $set: { doneAt: new Date() } });

  void checkIncentives(String(ride.pilotId), cityId);
  return { grossPaise, netPaise, commissionPaise: totalPlatform };
}

export async function checkIncentives(pilotId: string, cityId: string) {
  const rules = await IncentiveRule.find({ enabled: true }).lean();
  if (!rules.length) return;

  const today = new Date();
  const ymd = today.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const { from, to } = istDayBounds(ymd, ymd);
  const todays = await Ride.find({
    pilotId,
    status: { $in: ['completed', 'paid'] },
    updatedAt: { $gte: from, $lte: to },
  })
    .select('riderId distanceM actualDistanceMeters fareTotalPaise updatedAt')
    .sort({ updatedAt: 1, _id: 1 }) // stable: which trip is "the extra one" must not depend on insert timing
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
    if ((r.fareTotalPaise ?? 0) < minFare) continue;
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
  const wallet = await ensureWallet(pilotId);
  wallet.balancePaise += amountPaise;
  await wallet.save();
  await appendLedger({
    type: 'incentive',
    party: 'pilot',
    amountPaise,
    pilotId,
    idempotencyKey,
    balanceAfterPaise: wallet.balancePaise,
    meta: { code, title },
    note: title ?? code,
  });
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
  const wallet = await ensureWallet(pilotId);
  return {
    balancePaise: wallet.balancePaise,
    duesPaise: wallet.duesPaise,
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

export async function requestPayout(
  pilotId: string,
  amountPaise: number,
  method: 'upi' | 'bank' | 'manual',
  upiId?: string,
) {
  if (amountPaise <= 0) throw new AppError('VALIDATION_ERROR', 'Invalid amount', 400);
  const wallet = await ensureWallet(pilotId);
  if (amountPaise > wallet.balancePaise) {
    throw new AppError('INSUFFICIENT_BALANCE', 'Not enough wallet balance', 400);
  }
  const pending = await PayoutRequest.findOne({
    pilotId,
    status: { $in: ['requested', 'approved'] },
  });
  if (pending) throw new AppError('PAYOUT_PENDING', 'You already have a pending payout', 409);

  let payout;
  try {
    payout = await PayoutRequest.create({
      pilotId,
      amountPaise,
      method,
      upiId,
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
  return { items: items.map((p) => serializePayout(p as InstanceType<typeof PayoutRequest>)), page, limit, total };
}

export async function processPayout(
  actor: string,
  payoutId: string,
  action: 'approve' | 'pay' | 'reject',
  adminNote?: string,
) {
  const payout = await PayoutRequest.findById(payoutId);
  if (!payout) throw new AppError('NOT_FOUND', 'Payout not found', 404);

  // Every transition is one conditional update on the current status, so two admins (or a double click)
  // can never both act on the same payout.
  if (action === 'approve') {
    const updated = await PayoutRequest.findOneAndUpdate(
      { _id: payoutId, status: 'requested' },
      { $set: { status: 'approved', adminNote, processedBy: actor } },
      { returnDocument: 'after' },
    );
    if (!updated) throw new AppError('INVALID_STATE', 'Not requested', 409);
    return serializePayout(updated);
  }

  if (action === 'reject') {
    const updated = await PayoutRequest.findOneAndUpdate(
      { _id: payoutId, status: { $in: ['requested', 'approved'] } },
      { $set: { status: 'rejected', adminNote, processedBy: actor, processedAt: new Date(), isOpen: false } },
      { returnDocument: 'after' },
    );
    if (!updated) throw new AppError('INVALID_STATE', 'Cannot reject', 409);
    return serializePayout(updated);
  }

  // pay — debit wallet atomically: the balance check and the decrement are ONE update, so parallel pays
  // cannot overdraw. If the payout was already settled by a parallel call, the debit is given back.
  if (!['requested', 'approved'].includes(payout.status)) {
    throw new AppError('INVALID_STATE', 'Cannot pay', 409);
  }
  await ensureWallet(String(payout.pilotId));
  const wallet = await PilotWallet.findOneAndUpdate(
    { pilotId: payout.pilotId, balancePaise: { $gte: payout.amountPaise } },
    { $inc: { balancePaise: -payout.amountPaise } },
    { returnDocument: 'after' },
  );
  if (!wallet) throw new AppError('INSUFFICIENT_BALANCE', 'Pilot balance too low', 400);
  const claimed = await PayoutRequest.findOneAndUpdate(
    { _id: payoutId, status: { $in: ['requested', 'approved'] } },
    { $set: { status: 'paid', adminNote, processedBy: actor, processedAt: new Date(), isOpen: false } },
    { returnDocument: 'after' },
  );
  if (!claimed) {
    await PilotWallet.updateOne({ pilotId: payout.pilotId }, { $inc: { balancePaise: payout.amountPaise } });
    throw new AppError('INVALID_STATE', 'Cannot pay', 409);
  }
  await appendLedger({
    type: 'payout',
    party: 'pilot',
    amountPaise: -payout.amountPaise,
    pilotId: String(payout.pilotId),
    payoutId: String(payout._id),
    idempotencyKey: `payout:${payout._id}`,
    balanceAfterPaise: wallet.balancePaise,
    note: 'Payout paid',
  });
  void import('../push/notificationService.js').then((m) =>
    m.notifyEvent('PAYOUT_SETTLED', String(payout.pilotId), { amount: Math.round(payout.amountPaise / 100) }),
  );
  return serializePayout(claimed);
}

export async function settleDues(actor: string, pilotId: string, amountPaise: number, note?: string) {
  const wallet = await ensureWallet(pilotId);
  const amt = Math.min(amountPaise, wallet.duesPaise);
  if (amt <= 0) throw new AppError('VALIDATION_ERROR', 'Nothing to settle', 400);
  wallet.duesPaise -= amt;
  await wallet.save();
  await appendLedger({
    type: 'dues_settlement',
    party: 'platform',
    amountPaise: amt,
    pilotId,
    idempotencyKey: `dues:${pilotId}:${Date.now()}`,
    duesAfterPaise: wallet.duesPaise,
    note: note ?? `Settled by ${actor}`,
    meta: { actor },
  });
  return getWallet(pilotId);
}

export async function getPilotReviews(pilotId: string, page: number, limit: number) {
  const filter = {
    pilotId: new Types.ObjectId(pilotId),
    pilotRating: { $gte: 1 },
    status: { $in: ['completed', 'paid'] as const },
  };
  const [recent, items, total, agg] = await Promise.all([
    Ride.find(filter as never).sort({ updatedAt: -1 }).limit(500).select('pilotRating pilotRatingTags').lean(),
    Ride.find(filter as never)
      .sort({ updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .select('pilotRating pilotRatingTags serviceType')
      .lean(),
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
      // Privacy: no route or timestamp is exposed, so a rating cannot be traced to a rider.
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
  };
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
  const cfg = await getQualityConfig();
  if (pilot.ratingCount && pilot.ratingCount >= 5 && pilot.ratingAvg != null) {
    if (pilot.ratingAvg < cfg.minRatingToGoOnline) {
      throw new AppError(
        'QUALITY_GATE',
        `Rating too low (${pilot.ratingAvg}). Minimum ${cfg.minRatingToGoOnline}`,
        403,
      );
    }
  }
  return true;
}

export async function computeCancelRate7d(pilotId: string) {
  const toYmd = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const fromD = new Date(`${toYmd}T12:00:00+05:30`);
  fromD.setDate(fromD.getDate() - 6);
  const fromYmd = fromD.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const { from, to } = istDayBounds(fromYmd, toYmd);
  const assigned = await Ride.countDocuments({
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
  const cancelledByPilot = await Ride.countDocuments({
    pilotId,
    status: 'cancelled_by_pilot',
    createdAt: { $gte: from, $lte: to },
  });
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
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .select(
        'phone name gender shaktiOptIn vehicleType vehicleNumber kycStatus online status suspendReason ratingAvg ratingCount createdAt',
      )
      .lean(),
    Pilot.countDocuments(filter as never),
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

export async function suspendPilot(actor: string, pilotId: string, reason: string) {
  await Pilot.updateOne(
    { _id: pilotId },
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
  const { markPilotOffline } = await import('../dispatch/index.js');
  markPilotOffline(pilotId);
  // Live sessions end now: no more token refreshes, and the access-token guard stops accepting this pilot.
  const { revokeAllRefreshTokens } = await import('../auth/service.js');
  await revokeAllRefreshTokens(pilotId);
  const { forgetAccountStatus } = await import('../../plugins/auth.js');
  forgetAccountStatus(pilotId);
  return { id: pilotId, status: 'suspended', reason, by: actor };
}

export async function unsuspendPilot(actor: string, pilotId: string) {
  await Pilot.updateOne(
    { _id: pilotId },
    { $set: { status: 'active' }, $unset: { suspendReason: 1, suspendedAt: 1 } },
  );
  return { id: pilotId, status: 'active', by: actor };
}

function serializePayout(p: { toObject: () => Record<string, unknown> }) {
  const o = p.toObject();
  return {
    id: String(o._id),
    pilotId: String(o.pilotId),
    amountPaise: o.amountPaise as number,
    status: o.status as string,
    method: o.method as string | undefined,
    upiId: o.upiId as string | undefined,
    note: o.note as string | undefined,
    adminNote: o.adminNote as string | undefined,
    processedAt: o.processedAt,
    createdAt: o.createdAt,
  };
}
