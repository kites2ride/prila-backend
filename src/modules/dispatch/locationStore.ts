import type { PilotDispatchStatus, PilotLiveState } from './types.js';

export interface LocationStore {
  upsert(state: PilotLiveState): void;
  get(pilotId: string): PilotLiveState | undefined;
  /** Keep a pilot's entry alive (sweep TTL) without moving them: only `updatedAt` advances. */
  touch(pilotId: string, at: number): boolean;
  remove(pilotId: string): void;
  setStatus(pilotId: string, status: PilotDispatchStatus, patch?: Partial<PilotLiveState>): boolean;
  /**
   * Atomically (one synchronous step) move an idle pilot to `offered` for this ride. False if the pilot is
   * gone or not idle, so two dispatch loops can never hold the same pilot.
   */
  claimOffer(pilotId: string, rideId: string, expiresAt: number): boolean;
  /** Back to idle, but ONLY if the pilot is still offered for exactly this ride. */
  releaseOffer(pilotId: string, rideId: string): boolean;
  /** Frees pilots stuck `offered` past their deadline (a dispatch loop died before it could release them). */
  releaseExpiredOffers(now?: number, graceMs?: number): string[];
  listByCells(cells: string[]): PilotLiveState[];
  listAll(): PilotLiveState[];
  /** Pilots currently tracked. */
  size(): number;
  sweepStale(ttlMs: number, now?: number, keep?: (p: PilotLiveState) => boolean): string[];
}

/** v1 hot path — later swap for RedisLocationStore without changing callers. */
export class InMemoryLocationStore implements LocationStore {
  private pilots = new Map<string, PilotLiveState>();
  private cellIndex = new Map<string, Set<string>>();

  upsert(state: PilotLiveState): void {
    const prev = this.pilots.get(state.pilotId);
    if (prev && prev.cell !== state.cell) {
      this.leaveCell(prev.cell, state.pilotId);
    }
    this.pilots.set(state.pilotId, state);
    this.enterCell(state.cell, state.pilotId);
  }

  get(pilotId: string): PilotLiveState | undefined {
    return this.pilots.get(pilotId);
  }

  touch(pilotId: string, at: number): boolean {
    const cur = this.pilots.get(pilotId);
    if (!cur) return false;
    if (at > cur.updatedAt) this.pilots.set(pilotId, { ...cur, updatedAt: at });
    return true;
  }

  remove(pilotId: string): void {
    const prev = this.pilots.get(pilotId);
    if (!prev) return;
    this.leaveCell(prev.cell, pilotId);
    this.pilots.delete(pilotId);
  }

  setStatus(pilotId: string, status: PilotDispatchStatus, patch?: Partial<PilotLiveState>): boolean {
    const cur = this.pilots.get(pilotId);
    if (!cur) return false;
    const next: PilotLiveState = { ...cur, ...patch, status };
    if (status === 'idle') {
      delete next.offerRideId;
      delete next.offerExpiresAt;
      // Became available just now (trip ended / offer dropped): the idle clock restarts.
      if (cur.status !== 'idle') next.idleSince = Date.now();
    }
    this.pilots.set(pilotId, next);
    return true;
  }

  claimOffer(pilotId: string, rideId: string, expiresAt: number): boolean {
    const cur = this.pilots.get(pilotId);
    if (!cur || cur.status !== 'idle') return false;
    this.pilots.set(pilotId, { ...cur, status: 'offered', offerRideId: rideId, offerExpiresAt: expiresAt });
    return true;
  }

  releaseOffer(pilotId: string, rideId: string): boolean {
    const cur = this.pilots.get(pilotId);
    if (!cur || cur.status !== 'offered' || cur.offerRideId !== rideId) return false;
    const next: PilotLiveState = { ...cur, status: 'idle', idleSince: Date.now() };
    delete next.offerRideId;
    delete next.offerExpiresAt;
    this.pilots.set(pilotId, next);
    return true;
  }

  releaseExpiredOffers(now = Date.now(), graceMs = 5_000): string[] {
    const freed: string[] = [];
    for (const [id, p] of this.pilots) {
      if (p.status === 'offered' && p.offerExpiresAt != null && now > p.offerExpiresAt + graceMs) {
        this.releaseOffer(id, p.offerRideId ?? '');
        freed.push(id);
      }
    }
    return freed;
  }

  listByCells(cells: string[]): PilotLiveState[] {
    const out: PilotLiveState[] = [];
    const seen = new Set<string>();
    for (const cell of cells) {
      const set = this.cellIndex.get(cell);
      if (!set) continue;
      for (const id of set) {
        if (seen.has(id)) continue;
        seen.add(id);
        const p = this.pilots.get(id);
        if (p) out.push(p);
      }
    }
    return out;
  }

  listAll(): PilotLiveState[] {
    return [...this.pilots.values()];
  }

  size(): number {
    return this.pilots.size;
  }

  sweepStale(ttlMs: number, now = Date.now(), keep?: (p: PilotLiveState) => boolean): string[] {
    const removed: string[] = [];
    for (const [id, p] of this.pilots) {
      if (keep?.(p)) continue;
      if (now - p.updatedAt > ttlMs) {
        this.remove(id);
        removed.push(id);
      }
    }
    return removed;
  }

  /** Test helper */
  clear(): void {
    this.pilots.clear();
    this.cellIndex.clear();
  }

  private enterCell(cell: string, pilotId: string) {
    let set = this.cellIndex.get(cell);
    if (!set) {
      set = new Set();
      this.cellIndex.set(cell, set);
    }
    set.add(pilotId);
  }

  private leaveCell(cell: string, pilotId: string) {
    const set = this.cellIndex.get(cell);
    if (!set) return;
    set.delete(pilotId);
    if (set.size === 0) this.cellIndex.delete(cell);
  }
}

export const locationStore = new InMemoryLocationStore();
