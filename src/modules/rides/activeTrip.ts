import { Ride } from './model.js';
import { ACTIVE_PILOT_STATUSES } from './stateMachine.js';

/**
 * What a GPS ping needs to know about a pilot's live trip, kept in memory so the routine 4 s ping does not run
 * `Ride.findOne` every time. Filled on the first ping after any change, dropped by the ride lifecycle
 * (accept / arrived / start / complete / cancel call invalidateActiveTrip) and by a safety TTL.
 */
export type ActiveTrip = {
  rideId: string;
  riderId: string;
  status: string;
  /** [lng, lat] of the pickup point. */
  pickup?: [number, number];
  nearbyNotified: boolean;
};

const TRIP_CACHE_MS = 60_000;
const trips = new Map<string, { trip: ActiveTrip | null; at: number }>();

export async function getActiveTrip(pilotId: string, now = Date.now()): Promise<ActiveTrip | null> {
  const hit = trips.get(pilotId);
  if (hit && now - hit.at < TRIP_CACHE_MS) return hit.trip;
  const r = await Ride.findOne({ pilotId, status: { $in: ACTIVE_PILOT_STATUSES } })
    .select('riderId status pickup.location nearbyNotifiedAt')
    .lean();
  const c = r?.pickup?.location?.coordinates;
  const trip: ActiveTrip | null = r
    ? {
        rideId: String(r._id),
        riderId: String(r.riderId),
        status: String(r.status),
        pickup: c && c.length >= 2 ? [c[0]!, c[1]!] : undefined,
        nearbyNotified: Boolean(r.nearbyNotifiedAt),
      }
    : null;
  trips.set(pilotId, { trip, at: now });
  return trip;
}

/** Call whenever a pilot's ride starts, changes status or ends. The next ping re-reads it once. */
export function invalidateActiveTrip(pilotId: string | null | undefined) {
  if (pilotId) trips.delete(String(pilotId));
}

/* ───────── per-ride write throttle (last-location write + breadcrumb sampling) ───────── */

export const LOCATION_WRITE_EVERY_MS = 12_000;
export const CRUMB_EVERY_MS = 15_000;
/** A crumb also needs this much movement, so a pilot waiting at a red light adds nothing... */
export const CRUMB_MIN_MOVE_M = 30;
/** ...except one heartbeat point a minute so a stopped trip still has timestamps. */
export const CRUMB_HEARTBEAT_MS = 60_000;

type PingState = { locAt: number; crumbAt: number; crumbLat?: number; crumbLng?: number };
const pings = new Map<string, PingState>();
const MAX_PING_STATES = 5000;

export function pingStateFor(rideId: string): PingState {
  let s = pings.get(rideId);
  if (!s) {
    if (pings.size >= MAX_PING_STATES) {
      const oldest = pings.keys().next().value;
      if (oldest !== undefined) pings.delete(oldest);
    }
    s = { locAt: 0, crumbAt: 0 };
    pings.set(rideId, s);
  }
  return s;
}

export function forgetRidePing(rideId: string) {
  pings.delete(rideId);
}

/** Test helper. */
export function _resetActiveTripCaches() {
  trips.clear();
  pings.clear();
}
