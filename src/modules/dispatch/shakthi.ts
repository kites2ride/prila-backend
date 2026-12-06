/**
 * Prila Shakthi matching rules, shared by the in-memory (H3) path and the legacy Mongo path.
 *  - A safety-paused pilot is never matched, for any ride.
 *  - Shakthi ride: ONLY female pilots.
 *  - Regular ride: female pilots with Shakthi-Only Mode ON are skipped, unless the rider is a woman, or it is a
 *    parcel inside the pilot's daytime window (06:00-19:00 IST) and the pilot allowed daytime parcels.
 * KYC / online / idle checks stay with the callers.
 */
export type ShakthiPilotFacts = {
  gender?: string | null;
  shakthiOnlyMode?: boolean | null;
  shakthiAllowDaytimeParcels?: boolean | null;
  safetyPaused?: boolean | null;
};

export type ShakthiRideFacts = {
  shakthiRequested: boolean;
  riderIsFemale: boolean;
  serviceType: string;
  now?: number;
};

const IST_OFFSET_MS = 5.5 * 3600 * 1000;
export const SHAKTHI_DAY_START_HOUR = 6;
export const SHAKTHI_DAY_END_HOUR = 19;

/** True between 06:00 and 19:00 Asia/Kolkata. */
export function isShakthiDaytime(now = Date.now()): boolean {
  const hour = new Date(now + IST_OFFSET_MS).getUTCHours();
  return hour >= SHAKTHI_DAY_START_HOUR && hour < SHAKTHI_DAY_END_HOUR;
}

export function shakthiPilotAllowed(p: ShakthiPilotFacts, ride: ShakthiRideFacts): boolean {
  if (p.safetyPaused === true) return false;
  if (ride.shakthiRequested) return p.gender === 'female';
  if (p.gender !== 'female' || p.shakthiOnlyMode !== true) return true;
  if (ride.riderIsFemale) return true;
  return ride.serviceType === 'parcel' && p.shakthiAllowDaytimeParcels === true && isShakthiDaytime(ride.now);
}

/** Same rules as a Mongo query fragment for the legacy $geoNear path. */
export function shakthiMongoFilter(ride: ShakthiRideFacts): Record<string, unknown> {
  const out: Record<string, unknown> = { safetyPaused: { $ne: true } };
  if (ride.shakthiRequested) {
    out.gender = 'female';
  } else if (!ride.riderIsFemale) {
    const daytimeParcel = ride.serviceType === 'parcel' && isShakthiDaytime(ride.now);
    out.$nor = [
      {
        gender: 'female',
        shakthiOnlyMode: true,
        ...(daytimeParcel ? { shakthiAllowDaytimeParcels: { $ne: true } } : {}),
      },
    ];
  }
  return out;
}
