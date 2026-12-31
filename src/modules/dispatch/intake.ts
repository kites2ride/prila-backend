import { z } from 'zod';
import { Pilot } from '../auth/model.js';
import { recordFlag } from '../fraud/service.js';
import { dispatchStats } from './stats.js';
import { resolveCity } from '../app/service.js';
import { serviceAreaFor } from '../zones/service.js';
import { haversineM } from '../rides/geo.js';
import { Ride } from '../rides/model.js';
import { ACTIVE_PILOT_STATUSES } from '../rides/stateMachine.js';
import { getDispatchConfig } from './config.js';
import { toCell } from './h3.js';
import { locationStore } from './locationStore.js';
import type { PilotLiveState } from './types.js';

export const pilotLocationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracyM: z.number().nonnegative().optional(),
  headingDeg: z.number().min(0).max(360).optional(),
  speedMps: z.number().nonnegative().optional(),
  recordedAt: z.union([z.string(), z.number()]).optional(),
  isMocked: z.boolean().optional(),
});

const CITY_RECHECK_M = 2000;
/** A recordedAt this far ahead of the server clock is never plausible (not just clock drift): reject it. */
const FAR_FUTURE_MS = 10 * 60_000;

/**
 * Evidence that a pilot's phone reported a mocked location: counter on the pilot + one fraud flag per pilot per hour
 * (so a stuck spoofing app cannot flood the review queue). Only pilots who may drive: anybody can sign up in the pilot
 * app, and an account without approved documents has nothing to fake. Never throws.
 */
export async function flagMockLocation(pilotId: string, details: Record<string, unknown> = {}) {
  dispatchStats.recordMockRejected();
  try {
    const res = await Pilot.updateOne(
      { _id: pilotId, status: 'active', kycStatus: 'approved' },
      { $set: { locationMockFlagged: true }, $inc: { mockLocationCount: 1 } },
    );
    if (!res.matchedCount) return;
  } catch {
    /* evidence only */
  }
  const hour = new Date().toISOString().slice(0, 13);
  await recordFlag({ type: 'MOCK_LOCATION', pilotId, details, dedupeKey: `mock_location:${pilotId}:${hour}` });
}
/**
 * GPS jitter deadband: a pilot who is idle / on a trip, moved less than this from their stored point and is slower than
 * STATIONARY_MAX_SPEED_MPS is standing still (stand, traffic light). Their entry is only kept alive; nothing else runs.
 */
export const STATIONARY_DEADBAND_M = 8;
export const STATIONARY_MAX_SPEED_MPS = 1;
/**
 * A pilot's eligibility (active, KYC approved, not paused, vehicle, gender...) is re-read from Mongo at most this
 * often; between reads the live entry answers, so a 4 s GPS ping costs no database read. Ops changes (suspend,
 * KYC, safety pause) call invalidatePilotProfile() to apply at the very next ping.
 */
export const PROFILE_CACHE_MS = 60_000;
/** Pilots rejected as offline / not eligible are remembered briefly so a stuck app's pings don't hit Mongo either. */
const REJECT_CACHE_MS = 15_000;
const rejected = new Map<string, { reason: string; until: number }>();

/** Force the next ping of this pilot to re-read their profile (go online, suspend, KYC / safety change). */
export function invalidatePilotProfile(pilotId: string) {
  rejected.delete(pilotId);
  const cur = locationStore.get(pilotId);
  if (cur) locationStore.setStatus(pilotId, cur.status, { profileCheckedAt: 0 });
}

export type PilotLocationPing =z.infer<typeof pilotLocationSchema>;

export type IntakeResult =
  | { ok: true; state: PilotLiveState; /** Within the jitter deadband: only the TTL was refreshed. */ stationary?: boolean }
  | {
      ok: false;
      reason: string;
      /** Offline in the middle of a trip: the fix passed every check and was stored, but gets no offers. */
      tracked?: boolean;
    };

type Fix = { lat: number; lng: number; updatedAt: number };

/** Anti-teleport: nobody covers the distance from their last accepted fix to here at more than `maxSpeedMps`. */
function impossibleJump(from: Fix, to: { lat: number; lng: number }, at: number, maxSpeedMps: number): boolean {
  const dtSec = Math.max(0.5, (at - from.updatedAt) / 1000);
  return haversineM({ lat: from.lat, lng: from.lng }, { lat: to.lat, lng: to.lng }) / dtSec > maxSpeedMps;
}

/**
 * Validate + apply a pilot location ping into the in-memory LocationStore.
 * Matching never reads Mongo for this.
 */
export async function ingestPilotLocation(
  pilotId: string,
  raw: unknown,
  opts?: { forceOnline?: boolean },
): Promise<IntakeResult> {
  const parsed = pilotLocationSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'invalid_payload' };

  const body = parsed.data;
  const cfg = await getDispatchConfig();
  // The phone's clock is not trusted: a timestamp further than the tolerance from server time is replaced by
  // server time (counted as clock skew); one far in the future is rejected outright.
  const nowMs = Date.now();
  let recordedAt = body.recordedAt
    ? typeof body.recordedAt === 'number'
      ? body.recordedAt
      : Date.parse(body.recordedAt)
    : nowMs;
  if (Number.isNaN(recordedAt)) return { ok: false, reason: 'bad_timestamp' };
  if (recordedAt > nowMs + FAR_FUTURE_MS) return { ok: false, reason: 'bad_timestamp' };
  if (Math.abs(recordedAt - nowMs) > cfg.clockSkewToleranceSec * 1000) {
    dispatchStats.recordClockSkew(nowMs);
    recordedAt = nowMs;
  }
  // Never ahead of the server: a future timestamp would buy extra "travel time" in the anti-teleport check.
  recordedAt = Math.min(recordedAt, nowMs);

  const existing = locationStore.get(pilotId);
  if (existing && recordedAt < existing.updatedAt) {
    return { ok: false, reason: 'stale_ping' };
  }

  if (body.accuracyM != null && body.accuracyM > cfg.maxAccuracyM) {
    return { ok: false, reason: 'accuracy_too_low' };
  }

  // Mock-GPS defence: a ping the phone itself marks as mocked never moves the pilot. It is counted and flagged.
  if (body.isMocked === true) {
    await flagMockLocation(pilotId, { lat: body.lat, lng: body.lng, accuracyM: body.accuracyM });
    if (existing) locationStore.setStatus(pilotId, existing.status, { flaggedMocked: true });
    return { ok: false, reason: 'mock_location' };
  }

  if (existing && impossibleJump(existing, body, recordedAt, cfg.maxSpeedMps)) {
    return { ok: false, reason: 'impossible_speed' };
  }

  // Offline during a trip: keep following the pilot (every fix still speed-checked against the last one), so
  // switching offline and back cannot be used to reappear at the pickup. No offers: the entry stays `online: false`.
  const trackOffline = (entry: PilotLiveState): IntakeResult => {
    locationStore.upsert({
      ...entry,
      lat: body.lat,
      lng: body.lng,
      cell: toCell(body.lat, body.lng, cfg.h3Resolution),
      headingDeg: body.headingDeg,
      speedMps: body.speedMps,
      accuracyM: body.accuracyM,
      updatedAt: recordedAt,
      online: false,
    });
    return { ok: false, reason: 'pilot_offline', tracked: true };
  };

  // Eligibility: from the live entry while fresh (no Mongo read), otherwise from the pilot's document.
  const recentReject = rejected.get(pilotId);
  if (recentReject && recentReject.until > Date.now() && !opts?.forceOnline) {
    if (recentReject.reason === 'pilot_offline' && existing?.status === 'on_ride') return trackOffline(existing);
    return { ok: false, reason: recentReject.reason };
  }
  const fresh =
    existing && existing.profileCheckedAt != null && Date.now() - existing.profileCheckedAt < PROFILE_CACHE_MS;
  let pilot: Awaited<ReturnType<typeof loadPilot>> = null;
  if (!fresh) {
    pilot = await loadPilot(pilotId);
    // No live entry (went offline and back, or the server restarted): the last stored fix is the reference instead.
    const saved = pilot?.location?.coordinates;
    if (!existing && saved?.length === 2 && pilot?.lastLocationAt) {
      const last = { lat: Number(saved[1]), lng: Number(saved[0]), updatedAt: pilot.lastLocationAt.getTime() };
      if (impossibleJump(last, body, recordedAt, cfg.maxSpeedMps)) return { ok: false, reason: 'impossible_speed' };
    }
    const reason = !pilot
      ? 'pilot_not_found'
      : pilot.status !== 'active' || pilot.kycStatus !== 'approved' || pilot.safetyPaused === true
        ? 'pilot_not_eligible'
        : !(opts?.forceOnline ?? pilot.online === true)
          ? 'pilot_offline'
          : null;
    if (reason) {
      rejected.set(pilotId, { reason, until: Date.now() + REJECT_CACHE_MS });
      // A pilot who just became ineligible must also stop being offered rides right now.
      if (existing && existing.status !== 'on_ride') locationStore.remove(pilotId);
      if (reason === 'pilot_offline') {
        if (existing?.status === 'on_ride') return trackOffline(existing);
        const trip = existing ? null : await activeTripId(pilotId);
        if (trip) {
          return trackOffline({
            pilotId, lat: body.lat, lng: body.lng, cell: '', updatedAt: recordedAt, status: 'on_ride', offerRideId: trip,
            serviceTypes: [], online: false, idleSince: Date.now(), profileCheckedAt: 0,
          });
        }
      }
      return { ok: false, reason };
    }
    rejected.delete(pilotId);
  }

  // Stationary: refresh the TTL (updatedAt) only. The stored coordinate stays as the anchor, so slow drift still
  // accumulates against it and breaks out of the deadband once the pilot really moves.
  if (
    existing &&
    (existing.status === 'idle' || existing.status === 'on_ride') &&
    (body.speedMps ?? 0) < STATIONARY_MAX_SPEED_MPS &&
    haversineM({ lat: existing.lat, lng: existing.lng }, { lat: body.lat, lng: body.lng }) < STATIONARY_DEADBAND_M
  ) {
    locationStore.touch(pilotId, recordedAt);
    return { ok: true, state: locationStore.get(pilotId)!, stationary: true };
  }
  const profile = pilot
    ? {
        vehicleType: pilot.vehicleType ?? undefined,
        gender: pilot.gender ?? undefined,
        shakthiOnlyMode: pilot.shakthiOnlyMode === true,
        shakthiAllowDaytimeParcels: pilot.shakthiAllowDaytimeParcels === true,
        kycStatus: pilot.kycStatus,
        safetyPaused: false,
        dbCityId: String(pilot.cityId ?? ''),
        ratingAvg: pilot.ratingAvg ?? undefined,
        ratingCount: pilot.ratingCount ?? 0,
        checkedAt: Date.now(),
      }
    : {
        vehicleType: existing!.vehicleType,
        gender: existing!.gender,
        shakthiOnlyMode: existing!.shakthiOnlyMode === true,
        shakthiAllowDaytimeParcels: existing!.shakthiAllowDaytimeParcels === true,
        kycStatus: existing!.kycStatus,
        safetyPaused: false,
        dbCityId: String(existing!.cityId ?? ''),
        ratingAvg: existing!.ratingAvg,
        ratingCount: existing!.ratingCount,
        checkedAt: existing!.profileCheckedAt ?? Date.now(),
      };

  // A pilot's city is never set by hand and is not permanent: it follows where they
  // are now (zone rules), so a pilot who drives from Warangal to Hyderabad is matched
  // there. Re-resolved only when they have no known position yet or moved > CITY_RECHECK_M,
  // to keep 4 s pings cheap; otherwise the last answer is carried over.
  let cityId = existing?.cityId;
  let outsideAreaMessage = existing?.outsideAreaMessage;
  const movedFar =
    !existing ||
    haversineM({ lat: existing.lat, lng: existing.lng }, { lat: body.lat, lng: body.lng }) > CITY_RECHECK_M;
  if (movedFar || (!cityId && !outsideAreaMessage)) {
    const area = await serviceAreaFor('pilot', { lat: body.lat, lng: body.lng });
    if (area.enforced && !area.inService) {
      cityId = undefined;
      outsideAreaMessage = area.message ?? 'You are outside Prila service areas, so you will not get rides here.';
    } else {
      outsideAreaMessage = undefined;
      // Zones not enforced (or no zone city): fall back to the nearest enabled city.
      cityId = area.cityId ?? (await resolveCity(body.lat, body.lng).then((c) => (c ? String(c._id) : undefined)));
    }
    if (profile.dbCityId !== (cityId ?? '')) {
      await Pilot.updateOne({ _id: pilotId }, cityId ? { $set: { cityId } } : { $unset: { cityId: '' } });
    }
  }

  const cell = toCell(body.lat, body.lng, cfg.h3Resolution);
  let prevStatus = existing?.status ?? 'idle';
  let activeRideId = existing?.offerRideId;
  // No live entry (first ping after a restart, or the pilot was swept during a GPS gap): the database knows if
  // they are on a trip. A pilot on an active ride is NEVER put back to idle, or they would be offered a second ride.
  // With a live entry the status is kept in step by the ride lifecycle (accept / complete / cancel), so routine
  // pings of a known pilot never query rides.
  if (!existing) {
    const onTrip = await activeTripId(pilotId);
    if (onTrip) {
      prevStatus = 'on_ride';
      activeRideId = onTrip;
    }
  }
  // Don't demote on_ride / offered just because of a ping
  const status = prevStatus === 'on_ride' || prevStatus === 'offered' ? prevStatus : 'idle';

  const state: PilotLiveState = {
    pilotId,
    lat: body.lat,
    lng: body.lng,
    cell,
    headingDeg: body.headingDeg,
    speedMps: body.speedMps,
    accuracyM: body.accuracyM,
    updatedAt: recordedAt,
    status,
    offerRideId: activeRideId,
    offerExpiresAt: existing?.offerExpiresAt,
    serviceTypes: profile.vehicleType ? [profile.vehicleType] : [],
    vehicleType: profile.vehicleType,
    cityId,
    outsideAreaMessage,
    gender: profile.gender,
    shakthiOnlyMode: profile.shakthiOnlyMode,
    shakthiAllowDaytimeParcels: profile.shakthiAllowDaytimeParcels,
    kycStatus: profile.kycStatus,
    safetyPaused: profile.safetyPaused,
    online: true,
    ratingAvg: profile.ratingAvg,
    ratingCount: profile.ratingCount,
    // First entry for this pilot (went online / first ping after a restart): the idle clock starts now.
    idleSince: existing?.idleSince ?? Date.now(),
    flaggedMocked: false,
    profileCheckedAt: profile.checkedAt,
  };

  locationStore.upsert(state);
  return { ok: true, state };
}

async function loadPilot(pilotId: string) {
  return Pilot.findById(pilotId)
    .select('status kycStatus safetyPaused online vehicleType gender shakthiOnlyMode shakthiAllowDaytimeParcels cityId ratingAvg ratingCount location lastLocationAt')
    .lean();
}

async function activeTripId(pilotId: string): Promise<string | null> {
  const ride = await Ride.findOne({ pilotId, status: { $in: ACTIVE_PILOT_STATUSES } }).select('_id').lean();
  return ride ? String(ride._id) : null;
}

/** No more offers. In the middle of a trip the entry stays (as offline): its last fix is the anti-teleport reference. */
export function markPilotOffline(pilotId: string) {
  rejected.delete(pilotId);
  if (locationStore.get(pilotId)?.status === 'on_ride') {
    locationStore.setStatus(pilotId, 'on_ride', { online: false, profileCheckedAt: 0 });
  } else {
    locationStore.remove(pilotId);
  }
}

/** Flip only the live Online flag, keeping position and status: dispatch skips the pilot from this moment on. */
export function setLiveOnline(pilotId: string, online: boolean) {
  const p = locationStore.get(pilotId);
  if (p) locationStore.setStatus(pilotId, p.status, { online });
}

export function markPilotOnRide(pilotId: string, rideId: string) {
  locationStore.setStatus(pilotId, 'on_ride', { offerRideId: rideId });
}

export function markPilotIdle(pilotId: string) {
  const p = locationStore.get(pilotId);
  if (!p) return;
  locationStore.setStatus(pilotId, 'idle');
}
