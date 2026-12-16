import { AppError } from '../../lib/errors.js';
import { AdminAuditLog } from '../app/model.js';
import { ReferralSettings } from './model.js';

const ID = 'default';

export type ReferralSettingsData = {
  enabled: boolean;
  riderRequiredTrips: number;
  riderRewardAmount: number;
  riderCouponValidityDays: number;
  pilotRequiredTrips: number;
  pilotRewardAmount: number;
  updatedAt: Date | null;
  updatedByAdminId: string | null;
};

/** Returns the singleton, creating it with the schema defaults on first use (race-safe upsert). */
export async function getReferralSettings(): Promise<ReferralSettingsData> {
  const d = (await ReferralSettings.findOneAndUpdate({ _id: ID }, { $setOnInsert: { _id: ID } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }).lean()) as unknown as ReferralSettingsData;
  return serialize(d);
}

/** Startup seed. Idempotent; the reader above also creates it lazily, so a fresh DB never lacks it. */
export const ensureReferralSettings = async () => {
  await getReferralSettings();
  // Legacy: the percentage field was removed (flat coupons only). Idempotent cleanup; reads ignore it anyway.
  await ReferralSettings.collection.updateOne({ _id: ID as never }, { $unset: { riderDiscountPercentage: '' } });
};

/** Throws 400 REFERRALS_DISABLED when the programme is off; otherwise returns the live settings. */
export async function requireReferralsEnabled(): Promise<ReferralSettingsData> {
  const s = await getReferralSettings();
  if (!s.enabled) throw new AppError('REFERRALS_DISABLED', 'Referrals are not available right now.', 400);
  return s;
}

function serialize(d: ReferralSettingsData): ReferralSettingsData {
  return {
    enabled: d.enabled,
    riderRequiredTrips: d.riderRequiredTrips,
    riderRewardAmount: d.riderRewardAmount,
    riderCouponValidityDays: d.riderCouponValidityDays,
    pilotRequiredTrips: d.pilotRequiredTrips,
    pilotRewardAmount: d.pilotRewardAmount,
    updatedAt: d.updatedAt ?? null,
    updatedByAdminId: d.updatedByAdminId ?? null,
  };
}

/** Public shape: rewards in RUPEES, no admin fields. */
export async function getPublicReferralConfig() {
  const s = await getReferralSettings();
  return {
    enabled: s.enabled,
    riderRequiredTrips: s.riderRequiredTrips,
    riderRewardAmount: s.riderRewardAmount / 100,
    pilotRequiredTrips: s.pilotRequiredTrips,
    pilotRewardAmount: s.pilotRewardAmount / 100,
  };
}

export async function updateReferralSettings(actor: string, patch: Omit<ReferralSettingsData, 'updatedAt' | 'updatedByAdminId'>) {
  const before = await getReferralSettings();
  const after = (await ReferralSettings.findOneAndUpdate({ _id: ID }, { $set: { ...patch, updatedByAdminId: actor } }, { returnDocument: 'after' }).lean()) as unknown as ReferralSettingsData;
  await AdminAuditLog.create({ actor, action: 'referral_settings.update', key: 'referral_settings', before, after });
  return serialize(after);
}
