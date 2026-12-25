import { randomInt } from 'node:crypto';
import { Types } from 'mongoose';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { createLogger } from '../../lib/logger.js';
import { Pilot, Rider } from '../auth/model.js';
import { Coupon } from '../coupons/model.js';
import { creditReferralReward } from '../ledger/service.js';
import { Ride } from '../rides/model.js';
import { ReferralRecord } from './model.js';
import { getReferralSettings, requireReferralsEnabled } from './settings.js';

export type ReferralKind = 'PILOT' | 'CUSTOMER';

/** No 0/O/1/I: codes are read aloud and typed from a message. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const isDup = (e: unknown) => !!e && typeof e === 'object' && (e as { code?: number }).code === 11000;

export const normalizeReferralCode = (raw: string) => raw.trim().toUpperCase();

/** Live rules from ReferralSettings (admin-editable); only the store links stay in env. */
async function cfg(kind: ReferralKind) {
  const e = env();
  const s = await getReferralSettings();
  return kind === 'PILOT'
    ? { prefix: 'PRL', requiredTrips: s.pilotRequiredTrips, rewardPaise: s.pilotRewardAmount, downloadUrl: e.PILOT_APP_DOWNLOAD_URL }
    : { prefix: 'PRC', requiredTrips: s.riderRequiredTrips, rewardPaise: s.riderRewardAmount, downloadUrl: e.CUSTOMER_APP_DOWNLOAD_URL };
}

type UserLean = { _id: Types.ObjectId; referralCode?: string | null; referredByCode?: string | null; name?: string | null };
/** Pilot and Rider share these fields; this narrow view keeps the generic code below type-safe. */
type UserModel = {
  findById(id: unknown): { select(f: string): { lean(): Promise<UserLean | null> } };
  findOne(f: Record<string, unknown>): { select(f: string): { lean(): Promise<UserLean | null> } };
  find(f: Record<string, unknown>): { select(f: string): { lean(): Promise<UserLean[]> } };
  updateOne(f: Record<string, unknown>, u: Record<string, unknown>): Promise<{ matchedCount: number }>;
};
const userModel = (kind: ReferralKind) => (kind === 'PILOT' ? Pilot : Rider) as unknown as UserModel;

function newCode(prefix: string) {
  let c = prefix;
  for (let i = 0; i < 5; i++) c += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return c;
}

export function shareUrlFor(kind: ReferralKind, code: string) {
  const base = kind === 'PILOT' ? env().PILOT_APP_DOWNLOAD_URL : env().CUSTOMER_APP_DOWNLOAD_URL;
  return `${base}${base.includes('?') ? '&' : '?'}ref=${code}`;
}

function shareMessages(kind: ReferralKind, code: string, pilotRewardPaise: number) {
  const url = shareUrlFor(kind, code);
  if (kind === 'PILOT') {
    const r = pilotRewardPaise / 100;
    return {
      shareMessageEn: `Drive with Prila and earn! Sign up as a pilot with my referral code ${code}. Download the app: ${url}`,
      shareMessageTe: `ప్రిలాతో డ్రైవ్ చేసి సంపాదించండి! నా రెఫరల్ కోడ్ ${code} తో పైలట్‌గా చేరండి (₹${r} బహుమతి). యాప్ డౌన్‌లోడ్: ${url}`,
    };
  }
  return {
    shareMessageEn: `Ride with Prila! Use my referral code ${code} when you sign up and get a ride coupon. Download the app: ${url}`,
    shareMessageTe: `ప్రిలాతో ప్రయాణించండి! సైన్ అప్ అయ్యేటప్పుడు నా రెఫరల్ కోడ్ ${code} వాడండి, రైడ్ కూపన్ పొందండి. యాప్ డౌన్‌లోడ్: ${url}`,
  };
}

/** Idempotent: returns the existing code, or creates one (unique, retried on collision). */
export async function generateCode(kind: ReferralKind, userId: string) {
  const M = userModel(kind);
  const { prefix } = await cfg(kind);
  const existing = await M.findById(userId).select('referralCode').lean();
  if (!existing) throw new AppError('NOT_FOUND', 'Account not found', 404);
  let code = existing.referralCode ?? null;
  for (let i = 0; !code && i < 10; i++) {
    const candidate = newCode(prefix);
    try {
      const res = await M.updateOne({ _id: userId, referralCode: null }, { $set: { referralCode: candidate } });
      if (res.matchedCount) code = candidate;
      else code = (await M.findById(userId).select('referralCode').lean())?.referralCode ?? null; // a parallel call won
    } catch (e) {
      if (!isDup(e)) throw e;
    }
  }
  if (!code) throw new AppError('INTERNAL', 'Could not create a referral code. Try again.', 500);
  return { referralCode: code, shareUrl: shareUrlFor(kind, code), ...shareMessages(kind, code, (await cfg('PILOT')).rewardPaise) };
}

/* ───────────── first-time rule + applying a code ───────────── */

/**
 * "Already onboarded": the flag, or (lazy check, no data migration) a pilot whose KYC is past not_started /
 * a rider who has any ride.
 */
export async function isOnboarded(kind: ReferralKind, userId: string): Promise<boolean> {
  if (kind === 'PILOT') {
    const p = await Pilot.findById(userId).select('onboardingCompleted kycStatus').lean();
    return !!p && (p.onboardingCompleted === true || (!!p.kycStatus && p.kycStatus !== 'not_started'));
  }
  const r = await Rider.findById(userId).select('onboardingCompleted').lean();
  if (!r) return false;
  return r.onboardingCompleted === true || !!(await Ride.exists({ riderId: userId }));
}

/**
 * THE single source of truth for "can this user still enter a referral code?". Used by every endpoint that exposes
 * `canApplyReferral` and by the apply path, so they cannot disagree.
 * canApplyReferral = no code saved yet AND still inside the first-time window (not onboarded).
 */
export async function getReferralState(kind: ReferralKind, userId: string): Promise<{ referredByCode: string | null; canApplyReferral: boolean }> {
  const me = await userModel(kind).findById(userId).select('referredByCode').lean();
  const referredByCode = me?.referredByCode ?? null;
  if (!me || referredByCode) return { referredByCode, canApplyReferral: false };
  return { referredByCode: null, canApplyReferral: !(await isOnboarded(kind, userId)) };
}

type ApplyPlan = { code: string; referrerId: Types.ObjectId | null; noop: boolean };

/**
 * Validates a code for this user WITHOUT changing anything (so a profile is never saved with a bad code).
 * noop = the same code is already saved for this user (re-saving the profile is harmless).
 */
export async function checkReferralCode(kind: ReferralKind, userId: string, raw: string): Promise<ApplyPlan> {
  const code = normalizeReferralCode(raw);
  const M = userModel(kind);
  const me = await M.findById(userId).select('referralCode referredByCode').lean();
  if (!me) throw new AppError('NOT_FOUND', 'Account not found', 404);
  if (me.referredByCode && me.referredByCode === code) return { code, referrerId: null, noop: true };
  await requireReferralsEnabled();
  const state = await getReferralState(kind, userId);
  if (!state.canApplyReferral) {
    if (state.referredByCode) throw new AppError('ALREADY_REFERRED', 'You have already added a referral code.', 400);
    throw new AppError('ALREADY_ONBOARDED', 'Referral codes can only be added when you first sign up.', 400);
  }
  if (me.referralCode && me.referralCode === code) throw new AppError('SELF_REFERRAL', 'You cannot use your own referral code.', 400);
  // A pilot code exists only on pilots and a customer code only on riders: look in this user type's collection.
  const referrer = await M.findOne({ referralCode: code }).select('_id').lean();
  if (!referrer) throw new AppError('INVALID_REFERRAL_CODE', 'This referral code is not valid.', 400);
  if (String(referrer._id) === String(userId)) throw new AppError('SELF_REFERRAL', 'You cannot use your own referral code.', 400);
  return { code, referrerId: referrer._id as Types.ObjectId, noop: false };
}

/** Saves a code that checkReferralCode accepted: the PENDING record (unique per referred user) + `referredByCode`. */
export async function commitReferralCode(kind: ReferralKind, userId: string, plan: ApplyPlan) {
  if (plan.noop || !plan.referrerId) return;
  const c = await cfg(kind);
  try {
    await ReferralRecord.create({
      userType: kind,
      referrerUserId: plan.referrerId,
      referredUserId: new Types.ObjectId(userId),
      codeUsed: plan.code,
      status: 'PENDING',
      requiredTrips: c.requiredTrips,
      rewardPaise: c.rewardPaise,
    });
  } catch (e) {
    if (isDup(e)) throw new AppError('ALREADY_REFERRED', 'You have already added a referral code.', 400);
    throw e;
  }
  await userModel(kind).updateOne({ _id: userId, referredByCode: null }, { $set: { referredByCode: plan.code } });
}

export async function applyCode(kind: ReferralKind, userId: string, raw: string) {
  const plan = await checkReferralCode(kind, userId, raw);
  await commitReferralCode(kind, userId, plan);
  return { referralCode: plan.code, status: 'PENDING' as const };
}

/** GET /pilot/profile: the pilot's own sign-up facts + referral state. */
export async function getPilotProfile(pilotId: string) {
  const p = await Pilot.findById(pilotId).select('name phone language citySlug vehicleType vehicleNumber kycStatus referralCode createdAt online').lean();
  if (!p) throw new AppError('NOT_FOUND', 'Account not found', 404);
  return {
    id: String(p._id),
    createdAt: (p as { createdAt?: Date }).createdAt ?? null,
    name: p.name ?? null,
    language: p.language ?? 'en',
    citySlug: p.citySlug ?? null,
    vehicleType: p.vehicleType ?? null,
    vehicleNumber: p.vehicleNumber ?? null,
    kycStatus: p.kycStatus ?? 'not_started',
    referralCode: p.referralCode ?? null,
    /** Server-side online intent (same as GET /pilot/kyc `online`). */
    online: p.online === true,
    ...(await getReferralState('PILOT', pilotId)),
  };
}

/** GET /rider/wallet: display-only credits (private referral/promo coupons), the rider's code, and referral state. */
export async function getRiderWallet(riderId: string) {
  const r = await Rider.findById(riderId).select('name ratingAvg referralCode').lean();
  if (!r) throw new AppError('NOT_FOUND', 'Account not found', 404);
  const code = r.referralCode ?? (await generateCode('CUSTOMER', riderId)).referralCode;
  const coupons = await Coupon.find({
    ownerRiderId: new Types.ObjectId(riderId),
    isActive: true,
    expiresAt: { $gt: new Date() },
    $expr: { $lt: ['$usedCount', { $ifNull: ['$maxTotalUses', 1] }] },
  })
    .select('code title description')
    .sort({ expiresAt: 1 })
    .limit(50)
    .lean();
  return {
    creditsPaise: 0,
    promos: coupons.map((c) => ({ code: c.code, title: c.title ?? null, description: c.description ?? null })),
    referral: { code, rewardPaise: (await cfg('CUSTOMER')).rewardPaise },
    rider: { name: r.name ?? null, rating: (r as { ratingAvg?: number }).ratingAvg ?? null },
    ...(await getReferralState('CUSTOMER', riderId)),
  };
}

/* ───────────── my code, stats, invited list ───────────── */

export async function getMe(kind: ReferralKind, userId: string, q: { page: number; limit: number }) {
  const me = await userModel(kind).findById(userId).select('referralCode').lean();
  if (!me) throw new AppError('NOT_FOUND', 'Account not found', 404);
  const c = await cfg(kind);
  // Lazy create: idempotent + race-safe (conditional update on referralCode: null, unique index on collision).
  const code = me.referralCode ?? (await generateCode(kind, userId)).referralCode;
  const state = await getReferralState(kind, userId);
  const base = { userType: kind, referrerUserId: new Types.ObjectId(userId) };
  const [agg, rows] = await Promise.all([
    ReferralRecord.aggregate<{ _id: string; n: number; paise: number }>([
      { $match: base },
      { $group: { _id: '$status', n: { $sum: 1 }, paise: { $sum: '$rewardPaise' } } },
    ]),
    ReferralRecord.find(base)
      .sort({ createdAt: -1, _id: -1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .lean(),
  ]);
  const n = (s: string) => agg.find((a) => a._id === s)?.n ?? 0;
  const names = new Map(
    (await userModel(kind).find({ _id: { $in: rows.map((r) => r.referredUserId) } }).select('name').lean()).map((u) => [
      String(u._id),
      (u.name ?? '').trim().split(/\s+/)[0] || null,
    ]),
  );
  return {
    referralCode: code,
    referredByCode: state.referredByCode,
    canApplyReferral: state.canApplyReferral,
    shareUrl: shareUrlFor(kind, code),
    ...shareMessages(kind, code, (await cfg('PILOT')).rewardPaise),
    requiredTrips: c.requiredTrips,
    rewardPaise: c.rewardPaise,
    stats: {
      totalInvited: agg.reduce((t, a) => t + a.n, 0),
      pendingCount: n('PENDING'),
      qualifiedCount: n('QUALIFIED') + n('CREDITED'),
      totalEarnedPaise: agg.find((a) => a._id === 'CREDITED')?.paise ?? 0,
    },
    page: q.page,
    limit: q.limit,
    referrals: rows.map((r) => ({
      name: names.get(String(r.referredUserId)) ?? null,
      status: r.status,
      completedTripsCount: r.completedTripsCount ?? 0,
      requiredTrips: r.requiredTrips,
      createdAt: r.createdAt,
    })),
  };
}

/* ───────────── qualification + reward ───────────── */

function couponCode() {
  let c = 'REF';
  for (let i = 0; i < 8; i++) c += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return c;
}

/** Whole rupees print without decimals (₹30), anything else with them (₹30.5). */
const rupees = (paise: number) => `₹${+(paise / 100).toFixed(2)}`;

/** One private single-use FLAT coupon (riderRewardAmount paise off, never above the fare) for one rider, idempotent per (record, party). */
async function issueCoupon(
  recordId: string,
  party: 'referrer' | 'referred',
  riderId: Types.ObjectId,
  rules: { riderRewardAmount: number; riderCouponValidityDays: number },
) {
  const issueKey = `referral:${recordId}:${party}`;
  const expiresAt = new Date(Date.now() + rules.riderCouponValidityDays * 86_400_000);
  const title = `Referral Reward - ${rupees(rules.riderRewardAmount)} Off`;
  for (let i = 0; i < 5; i++) {
    try {
      await Coupon.create({
        code: couponCode(),
        title,
        description: 'Thanks for spreading the word about Prila.',
        discountType: 'flat',
        discountValue: rules.riderRewardAmount,
        minFarePaise: 0,
        maxTotalUses: 1,
        maxUsesPerUser: 1,
        isPublic: false,
        isActive: true,
        audience: 'all',
        expiresAt,
        ownerRiderId: riderId,
        issueKey,
      } as never);
      return;
    } catch (e) {
      if (!isDup(e)) throw e;
      if (await Coupon.exists({ issueKey })) return; // already issued
    }
  }
  throw new Error('could not allocate a unique referral coupon code');
}

/** QUALIFIED -> pay the reward -> CREDITED. Every step is idempotent, so a crash or replay just continues. */
async function pay(rec: { _id: Types.ObjectId; userType: string; referrerUserId: Types.ObjectId; referredUserId: Types.ObjectId; rewardPaise: number }) {
  const id = String(rec._id);
  if (rec.rewardPaise > 0) {
    if (rec.userType === 'PILOT') {
      await creditReferralReward(String(rec.referrerUserId), id, rec.rewardPaise);
    } else {
      const rules = await getReferralSettings();
      await issueCoupon(id, 'referrer', rec.referrerUserId, rules);
      await issueCoupon(id, 'referred', rec.referredUserId, rules);
    }
  }
  await ReferralRecord.updateOne({ _id: rec._id, status: 'QUALIFIED' }, { $set: { status: 'CREDITED', creditedAt: new Date() } });
}

/** PENDING -> QUALIFIED when the rules are met (conditional update: concurrent calls cannot both win), then pay. */
async function advance(recordId: Types.ObjectId) {
  const rec = await ReferralRecord.findById(recordId).lean();
  if (!rec) return;
  if (!(await getReferralSettings()).enabled) return; // rewards are held while the programme is off; they resume on the next trip / approval once it is on again
  if (rec.status === 'PENDING') {
    if ((rec.completedTripsCount ?? 0) < rec.requiredTrips) return;
    if (rec.userType === 'PILOT') {
      const ok = await Pilot.exists({ _id: rec.referredUserId, kycStatus: 'approved' });
      if (!ok) return;
    }
    const q = await ReferralRecord.findOneAndUpdate(
      { _id: rec._id, status: 'PENDING' },
      { $set: { status: 'QUALIFIED', qualifiedAt: new Date() } },
      { returnDocument: 'after' },
    ).lean();
    if (!q) return; // someone else moved it; they pay
    return pay(q);
  }
  if (rec.status === 'QUALIFIED') return pay(rec); // resume after a crash
}

const last10 = (phone?: string | null) => (phone ?? '').replace(/\D/g, '').slice(-10);

/**
 * Anti-farming: a ride does not count when its other side is the referrer or the referred user's own second
 * account. A ride has one rider and one pilot, and codes are type-bound (pilot->pilot, rider->rider), so the two
 * people can only meet when one human holds both a Rider and a Pilot account. Those accounts share a phone number.
 * The referrer's pilot account driving the referred rider (or vice versa) therefore never counts.
 */
async function ridePairsReferralParties(
  rec: { userType: string; referrerUserId: Types.ObjectId; referredUserId: Types.ObjectId },
  ride: { riderId?: Types.ObjectId | null; pilotId?: Types.ObjectId | null },
): Promise<boolean> {
  const isCustomer = rec.userType === 'CUSTOMER';
  const otherSide = isCustomer ? ride.pilotId : ride.riderId; // the counterparty is the other kind of account
  if (!otherSide) return false;
  const phoneOf = async (kind: 'rider' | 'pilot', id: Types.ObjectId) =>
    last10((kind === 'rider' ? await Rider.findById(id).select('phone').lean() : await Pilot.findById(id).select('phone').lean())?.phone);
  const sameKind = isCustomer ? 'rider' : 'pilot';
  const [o, referrerPhone, referredPhone] = await Promise.all([
    phoneOf(isCustomer ? 'pilot' : 'rider', otherSide),
    phoneOf(sameKind, rec.referrerUserId),
    phoneOf(sameKind, rec.referredUserId),
  ]);
  if (!o) return false;
  return o === referrerPhone || o === referredPhone;
}

/** A completed (paid) ride counts once for the rider's and the pilot's pending referral records. */
export async function processRideCompletion(rideId: string) {
  const ride = await Ride.findById(rideId).select('riderId pilotId status suspiciousTrip').lean();
  if (!ride || !['completed', 'paid'].includes(ride.status)) return;
  // A trip flagged as fake (no real movement / far too short) never counts toward a referral reward.
  const suspicious = ride.suspiciousTrip === true;
  const parties: Array<[ReferralKind, Types.ObjectId | null | undefined]> = [
    ['CUSTOMER', ride.riderId as Types.ObjectId],
    ['PILOT', ride.pilotId as Types.ObjectId | null | undefined],
  ];
  for (const [userType, userId] of parties) {
    if (!userId) continue;
    try {
      const rec = await ReferralRecord.findOne({ userType, referredUserId: userId, status: { $in: ['PENDING', 'QUALIFIED'] } })
        .select('_id userType referrerUserId referredUserId')
        .lean();
      if (!rec) continue;
      if (suspicious) {
        createLogger().warn({ rideId, userType }, 'referral ride not counted: suspicious trip');
      } else if (await ridePairsReferralParties(rec as never, ride as never)) {
        // Not counted, but still advance below so a half-finished payout is resumed.
        createLogger().warn({ rideId, userType }, 'referral ride not counted: referrer and referred user on the same ride');
      } else {
        await ReferralRecord.updateOne(
          { _id: rec._id, status: 'PENDING', countedRideIds: { $ne: rideId } },
          { $inc: { completedTripsCount: 1 }, $push: { countedRideIds: { $each: [rideId], $slice: -50 } } },
        );
      }
      await advance(rec._id as Types.ObjectId);
    } catch (e) {
      createLogger().error({ err: (e as Error).message, rideId, userType }, 'referral processing failed');
    }
  }
}

/** Called when a pilot is approved: a pilot who already finished the trips before approval is not stuck. */
export async function reevaluatePilotReferral(pilotId: string) {
  try {
    const rec = await ReferralRecord.findOne({ userType: 'PILOT', referredUserId: pilotId, status: { $in: ['PENDING', 'QUALIFIED'] } })
      .select('_id')
      .lean();
    if (rec) await advance(rec._id as Types.ObjectId);
  } catch (e) {
    createLogger().error({ err: (e as Error).message }, 'referral re-evaluation failed');
  }
}
