import { beforeEach, describe, expect, it } from 'vitest';
import { DispatchStats, MATCH_RING_SIZE, ROLLING_WINDOW_MS } from '../src/modules/dispatch/stats.js';

describe('DispatchStats ring buffer', () => {
  let s: DispatchStats;
  beforeEach(() => {
    s = new DispatchStats();
  });

  it('is null / zero before any data', () => {
    expect(s.summary(0)).toEqual({ avgMatchMs: null, p90MatchMs: null, matchSamples: 0, offerTimeoutsLast1h: 0, noPilotLast1h: 0 });
  });

  it('computes the average and nearest-rank p90', () => {
    for (let ms = 1000; ms <= 10_000; ms += 1000) s.recordMatch(ms); // 1..10 s
    const r = s.summary(0);
    expect(r.avgMatchMs).toBe(5500);
    expect(r.p90MatchMs).toBe(9000); // ceil(0.9 * 10) = 9th value
    expect(r.matchSamples).toBe(10);
  });

  it('keeps only the last 200 matches, overwriting the oldest', () => {
    for (let i = 0; i < MATCH_RING_SIZE; i++) s.recordMatch(10_000);
    for (let i = 0; i < MATCH_RING_SIZE; i++) s.recordMatch(1_000); // pushes every old value out
    const r = s.summary(0);
    expect(r.matchSamples).toBe(MATCH_RING_SIZE);
    expect(r.avgMatchMs).toBe(1000);
    expect(r.p90MatchMs).toBe(1000);
  });

  it('ignores impossible durations', () => {
    s.recordMatch(-5);
    s.recordMatch(Number.NaN);
    expect(s.summary(0).matchSamples).toBe(0);
  });
});

describe('DispatchStats rolling 1-hour counters', () => {
  it('counts timeouts and no-pilot outcomes only inside the last hour', () => {
    const s = new DispatchStats();
    const t0 = 1_000_000_000_000;
    s.recordTimeout(t0);
    s.recordTimeout(t0 + 10 * 60_000);
    s.recordNoPilot(t0 + 20 * 60_000);
    expect(s.summary(t0 + 30 * 60_000)).toMatchObject({ offerTimeoutsLast1h: 2, noPilotLast1h: 1 });

    // 61 minutes after the first timeout it has rolled off; the 10-minute-old one is still counted.
    expect(s.summary(t0 + ROLLING_WINDOW_MS + 60_000)).toMatchObject({ offerTimeoutsLast1h: 1, noPilotLast1h: 1 });
    expect(s.summary(t0 + 3 * ROLLING_WINDOW_MS)).toMatchObject({ offerTimeoutsLast1h: 0, noPilotLast1h: 0 });
  });

  it('reset clears everything', () => {
    const s = new DispatchStats();
    s.recordMatch(500);
    s.recordTimeout();
    s.recordNoPilot();
    s.reset();
    expect(s.summary()).toMatchObject({ matchSamples: 0, offerTimeoutsLast1h: 0, noPilotLast1h: 0 });
  });
});
