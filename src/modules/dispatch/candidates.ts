import { createLogger } from '../../lib/logger.js';
import { haversineM } from '../rides/geo.js';
import { getDispatchConfig, type DispatchConfig } from './config.js';
import { cellsAtRing, toCell } from './h3.js';
import { locationStore } from './locationStore.js';
import { shakthiPilotAllowed } from './shakthi.js';
import type { Candidate, DispatchLogEntry } from './types.js';

type RankConfig = Pick<
  DispatchConfig,
  | 'maxPickupDistanceM'
  | 'rankWeightDistance'
  | 'rankWeightRating'
  | 'rankWeightIdle'
  | 'rankIdleCapMin'
  | 'rankNeutralRating'
  | 'rankMinRatings'
>;

/**
 * Composite ranking score, ascending (lower is offered first):
 *   w_d * (distance / maxPickupDistance) - w_r * ((effectiveRating - 3) / 2) - w_i * (min(idleMin, cap) / cap)
 * A pilot with fewer than `rankMinRatings` ratings counts as `rankNeutralRating`, so a new pilot is neither
 * favoured nor punished. Distance is the main term; rating and idle time re-order pilots at similar distances.
 */
export function rankScore(
  p: { distanceM: number; ratingAvg?: number; ratingCount?: number; idleSince: number },
  cfg: RankConfig,
  now: number,
): number {
  const rated = (p.ratingCount ?? 0) >= cfg.rankMinRatings && p.ratingAvg != null;
  const rating = rated ? (p.ratingAvg as number) : cfg.rankNeutralRating;
  const cap = Math.max(1, cfg.rankIdleCapMin);
  const idleMin = Math.max(0, now - p.idleSince) / 60_000;
  return (
    cfg.rankWeightDistance * (p.distanceM / Math.max(1, cfg.maxPickupDistanceM)) -
    cfg.rankWeightRating * ((rating - 3) / 2) -
    cfg.rankWeightIdle * (Math.min(idleMin, cap) / cap)
  );
}

export async function findCandidates(input: {
  pickupLat: number;
  pickupLng: number;
  serviceType: string;
  excludePilotIds: string[];
  shakthiRequested?: boolean;
  riderIsFemale?: boolean;
  now?: number;
  /**
   * When set, the chosen pilots are claimed (idle -> offered for this ride) in the SAME synchronous step that
   * picked them. Nothing awaits between "looked idle" and "claimed", so two searches in one process can never
   * end up with the same pilot. Only the pilots actually claimed are returned.
   */
  claim?: { rideId: string; deadlineMs: number };
}): Promise<{ candidates: Candidate[]; log: DispatchLogEntry }> {
  const started = Date.now();
  const cfg = await getDispatchConfig();
  const now = input.now ?? Date.now();
  const ttlMs = cfg.locationTtlSec * 1000;
  const origin = toCell(input.pickupLat, input.pickupLng, cfg.h3Resolution);
  const exclude = new Set(input.excludePilotIds);
  const scan = (skip: ReadonlySet<string>) => {
    const found: Candidate[] = [];
    const cellsSearched: string[] = [];

    for (let k = 0; k <= cfg.maxRingK; k++) {
      const ring = cellsAtRing(origin, k);
      cellsSearched.push(...ring);
      const pilots = locationStore.listByCells(ring);

      for (const p of pilots) {
        if (exclude.has(p.pilotId) || skip.has(p.pilotId)) continue;
        if (p.status !== 'idle') continue; // never offer to offered / on_ride
        if (!p.online) continue;
        if (p.flaggedMocked) continue;
        if (now - p.updatedAt > ttlMs) continue;
        if (p.kycStatus && p.kycStatus !== 'approved') continue;
        if (
          !shakthiPilotAllowed(p, {
            shakthiRequested: input.shakthiRequested === true,
            riderIsFemale: input.riderIsFemale === true,
            serviceType: input.serviceType,
            now,
          })
        ) {
          continue;
        }
        if (!vehicleMatches(p.vehicleType, input.serviceType)) continue;

        const distanceM = haversineM(
          { lat: input.pickupLat, lng: input.pickupLng },
          { lat: p.lat, lng: p.lng },
        );
        if (distanceM > cfg.maxPickupDistanceM) continue;

        found.push({
          pilotId: p.pilotId,
          lat: p.lat,
          lng: p.lng,
          cell: p.cell,
          distanceM,
          vehicleType: p.vehicleType,
          score: rankScore({ distanceM, ratingAvg: p.ratingAvg, ratingCount: p.ratingCount, idleSince: p.idleSince }, cfg, now),
        });
      }

      // The whole ring above is scanned before stopping, so pilots in the same ring are compared fairly.
      if (found.length >= cfg.minCandidates) break;
    }

    found.sort((a, b) => (a.score ?? 0) - (b.score ?? 0) || a.distanceM - b.distanceM);
    const limited = found.slice(0, Math.max(cfg.batchSize, cfg.minCandidates));
    return { limited, cellsSearched };
  };

  // Over-limit pilots (unpaid dues above the cap) must not burn ride offers. The location store has no wallet data,
  // so do a BATCHED wallet lookup for the pilots the scan would pick (no N+1), re-scanning a few times if some are
  // dropped so replacements are checked too. The scan itself stays synchronous so claiming is still atomic. Fails open.
  const skip = new Set<string>();
  const checked = new Set<string>();
  for (let pass = 0; pass < 3; pass++) {
    const ids = scan(skip).limited.map((c) => c.pilotId).filter((id) => !checked.has(id));
    if (!ids.length) break;
    ids.forEach((id) => checked.add(id));
    try {
      const { findPilotsOverDuesCap } = await import('../ledger/service.js');
      const over = await findPilotsOverDuesCap(ids);
      if (!over.size) break;
      over.forEach((id) => skip.add(id));
    } catch (err) {
      createLogger().error({ err: (err as Error).message }, 'dispatch dues-cap lookup failed; not excluding pilots');
      break;
    }
  }

  const { limited, cellsSearched } = scan(skip);
  // NO await from the pilot scan above to here: that is what makes the claim atomic.
  let chosen = limited.slice(0, cfg.batchSize);
  if (input.claim) {
    const { rideId, deadlineMs } = input.claim;
    chosen = chosen.filter((c) => locationStore.claimOffer(c.pilotId, rideId, deadlineMs));
  }

  return {
    candidates: chosen,
    log: {
      at: new Date().toISOString(),
      event: 'candidate_search',
      cells: cellsSearched,
      candidateCount: limited.length,
      pilotIds: chosen.map((c) => c.pilotId),
      ms: Date.now() - started,
    },
  };
}

function vehicleMatches(vehicleType: string | undefined, serviceType: string): boolean {
  if (!vehicleType) return false;
  if (serviceType === 'parcel') return vehicleType === 'bike' || vehicleType === 'parcel';
  if (serviceType === 'logistics') {
    return vehicleType === serviceType || vehicleType === 'bike' || vehicleType === 'auto';
  }
  return vehicleType === serviceType;
}
