import { describe, expect, it } from 'vitest';
import { priceTrip, roundToRupeePaise } from '../src/modules/rides/fare.js';

describe('whole-rupee fares', () => {
  it('rounds paise to the nearest rupee', () => {
    expect(roundToRupeePaise(3541)).toBe(3500);
    expect(roundToRupeePaise(3550)).toBe(3600);
    expect(roundToRupeePaise(3449)).toBe(3400);
  });

  it('priceTrip returns a whole-rupee fare', () => {
    const r = priceTrip(
      { baseFarePaise: 2000, perKmPaise: 713, perMinutePaise: 103, waitingPerMinutePaise: 0 },
      { distanceM: 2373, durationSec: 411, nightMultiplier: 1, rushMultiplier: 1, demandMultiplier: 1.07, maxMultiplier: 2 },
    );
    expect(r.farePaise % 100).toBe(0);
  });
});
