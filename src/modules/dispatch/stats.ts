/**
 * In-memory dispatch statistics for the admin metrics page: a fixed-size ring of recent match durations and
 * rolling one-hour event counters. Per process and lost on restart, which is fine for an ops dashboard; nothing
 * here touches Mongo.
 */

export const MATCH_RING_SIZE = 200;
export const ROLLING_WINDOW_MS = 60 * 60 * 1000;

/** Timestamps of events in the last hour; old ones are dropped on every write and read, so the list stays small. */
class RollingCounter {
  private times: number[] = [];

  record(now: number) {
    this.prune(now);
    this.times.push(now);
  }

  count(now: number): number {
    this.prune(now);
    return this.times.length;
  }

  clear() {
    this.times = [];
  }

  private prune(now: number) {
    const cutoff = now - ROLLING_WINDOW_MS;
    let i = 0;
    while (i < this.times.length && this.times[i]! <= cutoff) i++;
    if (i > 0) this.times.splice(0, i);
  }
}

export type DispatchStatsSummary = {
  /** Mean of the last (up to) 200 matches, ms; null before the first match. */
  avgMatchMs: number | null;
  /** 90th percentile (nearest rank) of the same window; null before the first match. */
  p90MatchMs: number | null;
  matchSamples: number;
  offerTimeoutsLast1h: number;
  noPilotLast1h: number;
};

export class DispatchStats {
  private readonly ring: number[] = [];
  private next = 0;
  private readonly timeouts = new RollingCounter();
  private readonly noPilot = new RollingCounter();
  private readonly clockSkew = new RollingCounter();
  private readonly mockRejected = new RollingCounter();

  /** A pilot accepted: `ms` is accept time minus the moment the search started. */
  recordMatch(ms: number) {
    if (!Number.isFinite(ms) || ms < 0) return;
    if (this.ring.length < MATCH_RING_SIZE) this.ring.push(ms);
    else this.ring[this.next] = ms;
    this.next = (this.next + 1) % MATCH_RING_SIZE;
  }

  recordTimeout(now = Date.now()) {
    this.timeouts.record(now);
  }

  recordNoPilot(now = Date.now()) {
    this.noPilot.record(now);
  }

  /** A GPS ping whose phone clock was off by more than the tolerance (stamped with server time instead). */
  recordClockSkew(now = Date.now()) {
    this.clockSkew.record(now);
  }

  /** A GPS ping rejected because the phone flagged it as a mock / fake location. */
  recordMockRejected(now = Date.now()) {
    this.mockRejected.record(now);
  }

  /** Spoof-protection counters (last hour). Kept out of summary() so that shape stays stable. */
  spoofCounters(now = Date.now()) {
    return { clockSkewLast1h: this.clockSkew.count(now), mockRejectedLast1h: this.mockRejected.count(now) };
  }

  summary(now = Date.now()): DispatchStatsSummary {
    const n = this.ring.length;
    let avg: number | null = null;
    let p90: number | null = null;
    if (n > 0) {
      const sorted = [...this.ring].sort((a, b) => a - b);
      avg = Math.round(sorted.reduce((s, v) => s + v, 0) / n);
      p90 = sorted[Math.max(0, Math.ceil(0.9 * n) - 1)]!;
    }
    return {
      avgMatchMs: avg,
      p90MatchMs: p90,
      matchSamples: n,
      offerTimeoutsLast1h: this.timeouts.count(now),
      noPilotLast1h: this.noPilot.count(now),
    };
  }

  /** Test helper */
  reset() {
    this.ring.length = 0;
    this.next = 0;
    this.timeouts.clear();
    this.noPilot.clear();
    this.clockSkew.clear();
    this.mockRejected.clear();
  }
}

export const dispatchStats = new DispatchStats();
