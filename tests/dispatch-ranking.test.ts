import { describe, expect, it, beforeEach } from 'vitest';
import { findCandidates, rankScore } from '../src/modules/dispatch/candidates.js';
import { dispatchDefaults } from '../src/modules/dispatch/config.js';
import { toCell } from '../src/modules/dispatch/h3.js';
import { locationStore } from '../src/modules/dispatch/locationStore.js';
import type { PilotLiveState } from '../src/modules/dispatch/types.js';
import { setupTestApp } from './helpers.js';

setupTestApp();

const ORIGIN = { lat: 17.9689, lng: 79.5941 };
const MIN = 60_000;
/** ~111 m per 0.001° of latitude. */
const north = (m: number) => ORIGIN.lat + m / 111_000;

function pilot(id: string, over: Partial<PilotLiveState> & { metersNorth?: number } = {}): PilotLiveState {
  const lat = north(over.metersNorth ?? 300);
  return {
    pilotId: id,
    lat,
    lng: ORIGIN.lng,
    cell: toCell(lat, ORIGIN.lng, 8),
    updatedAt: Date.now(),
    idleSince: Date.now(),
    status: 'idle',
    serviceTypes: ['bike'],
    vehicleType: 'bike',
    online: true,
    kycStatus: 'approved',
    ...over,
  };
}

const search = (extra: Partial<Parameters<typeof findCandidates>[0]> = {}) =>
  findCandidates({ pickupLat: ORIGIN.lat, pickupLng: ORIGIN.lng, serviceType: 'bike', excludePilotIds: [], ...extra });

describe('rankScore', () => {
  const cfg = dispatchDefaults;
  const now = 1_000_000_000_000;

  it('matches the documented formula', () => {
    // 1500 m of 3000, rating 5 (3 ratings -> n/a, 10 ratings -> used), idle 15 of 30 min
    const s = rankScore({ distanceM: 1500, ratingAvg: 5, ratingCount: 10, idleSince: now - 15 * MIN }, cfg, now);
    expect(s).toBeCloseTo(0.6 * 0.5 - 0.2 * 1 - 0.2 * 0.5, 10);
  });

  it('uses the neutral rating below rankMinRatings, so a 5.0 from 4 ratings gets no boost', () => {
    const few = rankScore({ distanceM: 1000, ratingAvg: 5, ratingCount: 4, idleSince: now }, cfg, now);
    const neutral = rankScore({ distanceM: 1000, ratingAvg: undefined, ratingCount: 0, idleSince: now }, cfg, now);
    expect(few).toBeCloseTo(neutral, 10);
    const enough = rankScore({ distanceM: 1000, ratingAvg: 5, ratingCount: 5, idleSince: now }, cfg, now);
    expect(enough).toBeLessThan(neutral);
  });

  it('caps idle credit at rankIdleCapMin', () => {
    const at30 = rankScore({ distanceM: 0, idleSince: now - 30 * MIN }, cfg, now);
    const at300 = rankScore({ distanceM: 0, idleSince: now - 300 * MIN }, cfg, now);
    expect(at300).toBeCloseTo(at30, 10);
  });
});

describe('findCandidates composite ranking', () => {
  beforeEach(() => locationStore.clear());

  it('distance dominates: a much closer pilot beats a better-rated, longer-idle far one', async () => {
    locationStore.upsert(pilot('near', { metersNorth: 200, ratingAvg: 3.2, ratingCount: 50 }));
    locationStore.upsert(pilot('far', { metersNorth: 2500, ratingAvg: 5, ratingCount: 50, idleSince: Date.now() - 60 * MIN }));
    const { candidates } = await search();
    expect(candidates.map((c) => c.pilotId)).toEqual(['near', 'far']);
  });

  it('a pilot with < 5 ratings is ranked as neutral (4.0), not by their raw average', async () => {
    // Same spot: only the rating differs. "lucky" has a perfect 5.0 but only 2 ratings -> neutral;
    // "solid" has 4.6 from 40 ratings -> genuinely better than neutral.
    locationStore.upsert(pilot('lucky', { ratingAvg: 5, ratingCount: 2 }));
    locationStore.upsert(pilot('solid', { ratingAvg: 4.6, ratingCount: 40 }));
    const { candidates } = await search();
    expect(candidates.map((c) => c.pilotId)).toEqual(['solid', 'lucky']);
  });

  it('idle time breaks a tie between otherwise equal pilots', async () => {
    locationStore.upsert(pilot('fresh', { idleSince: Date.now() - 1 * MIN }));
    locationStore.upsert(pilot('waiting', { idleSince: Date.now() - 25 * MIN }));
    const { candidates } = await search();
    expect(candidates[0]!.pilotId).toBe('waiting');
  });

  it('takes batchSize best and claims exactly those', async () => {
    for (let i = 0; i < 8; i++) locationStore.upsert(pilot(`p${i}`, { metersNorth: 100 + i * 150 }));
    const { candidates } = await search({ claim: { rideId: 'r1', deadlineMs: Date.now() + 15_000 } });
    expect(candidates).toHaveLength(dispatchDefaults.batchSize);
    expect(candidates.map((c) => c.pilotId)).toEqual(['p0', 'p1', 'p2', 'p3', 'p4']);
    expect(locationStore.get('p0')!.status).toBe('offered');
    expect(locationStore.get('p7')!.status).toBe('idle');
  });
});

describe('idleSince bookkeeping', () => {
  beforeEach(() => locationStore.clear());

  it('restarts when an offer is released and when a trip ends, but not on a plain status no-op', () => {
    const old = Date.now() - 20 * MIN;
    locationStore.upsert(pilot('a', { idleSince: old }));
    expect(locationStore.claimOffer('a', 'r1', Date.now() + 15_000)).toBe(true);
    expect(locationStore.get('a')!.idleSince).toBe(old); // claiming does not reset it
    expect(locationStore.releaseOffer('a', 'r1')).toBe(true);
    const afterRelease = locationStore.get('a')!.idleSince;
    expect(afterRelease).toBeGreaterThan(old);

    locationStore.setStatus('a', 'on_ride', { offerRideId: 'r2' });
    locationStore.setStatus('a', 'idle'); // trip completed / cancelled
    expect(locationStore.get('a')!.idleSince).toBeGreaterThanOrEqual(afterRelease);

    const before = locationStore.get('a')!.idleSince;
    locationStore.setStatus('a', 'idle', { ratingAvg: 4.9, ratingCount: 12 }); // rating sync keeps the clock
    expect(locationStore.get('a')!.idleSince).toBe(before);
    expect(locationStore.size()).toBe(1);
  });
});
