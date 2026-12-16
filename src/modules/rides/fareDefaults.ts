import type { Types } from 'mongoose';
import { FareRule } from '../app/model.js';

export const FARE_SERVICE_TYPES = ['bike', 'auto', 'parcel', 'logistics'] as const;

/** Starting rates (paise) for a new city. Ops tune them per city in the admin panel. */
export const FARE_DEFAULTS: Record<(typeof FARE_SERVICE_TYPES)[number], { base: number; perKm: number; perMin: number; min: number }> = {
  bike: { base: 2000, perKm: 800, perMin: 100, min: 3000 },
  auto: { base: 3000, perKm: 1200, perMin: 150, min: 5000 },
  parcel: { base: 2500, perKm: 900, perMin: 100, min: 4000 },
  logistics: { base: 5000, perKm: 1500, perMin: 200, min: 8000 },
};

/** Pickup-waiting defaults, also used as read-time fallbacks for fare rules saved before these fields existed. */
export const WAITING_DEFAULTS = { waitingPerMinutePaise: 100, freeWaitSeconds: 180, maxWaitingPaise: 3000 } as const;

/** Insert default fare rules for every service the city is missing. Never overwrites an existing rule. */
export async function ensureDefaultFareRules(cityId: Types.ObjectId | string) {
  for (const type of FARE_SERVICE_TYPES) {
    const f = FARE_DEFAULTS[type];
    await FareRule.updateOne(
      { cityId, serviceType: type },
      {
        $setOnInsert: {
          cityId,
          serviceType: type,
          version: 1,
          baseFarePaise: f.base,
          perKmPaise: f.perKm,
          perMinutePaise: f.perMin,
          minimumFarePaise: f.min,
          nightMultiplier: 1.2,
          surgeMultiplier: 1,
          waitingPerMinutePaise: 100,
          freeWaitSeconds: WAITING_DEFAULTS.freeWaitSeconds,
          maxWaitingPaise: WAITING_DEFAULTS.maxWaitingPaise,
          cancellationFeePaise: 2000,
          platformFeePaise: 500,
        },
      },
      { upsert: true },
    );
  }
  await backfillWaitingFields(cityId);
}

/** Idempotent: fill the waiting fields on rules that predate them. Never touches a rule that already has them. */
export async function backfillWaitingFields(cityId?: Types.ObjectId | string) {
  const scope = cityId ? { cityId } : {};
  for (const field of ['waitingPerMinutePaise', 'freeWaitSeconds', 'maxWaitingPaise'] as const) {
    await FareRule.updateMany(
      { ...scope, [field]: { $exists: false } },
      { $set: { [field]: WAITING_DEFAULTS[field] } },
    );
  }
}

