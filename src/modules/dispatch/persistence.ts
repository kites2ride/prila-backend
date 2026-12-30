import { createLogger } from '../../lib/logger.js';
import { Pilot } from '../auth/model.js';
import { getDispatchConfig } from './config.js';
import { locationStore } from './locationStore.js';
import type { PilotLiveState } from './types.js';

let sweepTimer: NodeJS.Timeout | undefined;
let persistTimer: NodeJS.Timeout | undefined;
const dirty = new Set<string>();
type SavedPosition = Pick<PilotLiveState, 'lng' | 'lat' | 'updatedAt' | 'cell'>;
/** Positions whose write failed, kept until a later write succeeds (the pilot may have left the live store by then). */
const unsaved = new Map<string, SavedPosition>();
let running: Promise<void> | undefined;

let logger: ReturnType<typeof createLogger> | null = null;
const log = () => (logger ??= createLogger());

export function markDirty(pilotId: string) {
  dirty.add(pilotId);
}

export function startDispatchWorkers() {
  stopDispatchWorkers();
  const sweep = () => void tickSweep().catch((err) => log().warn({ err }, 'dispatch sweep failed'));
  const persist = () => void persistPositions();
  sweep();
  persist();
  void getDispatchConfig().then((cfg) => {
    sweepTimer = setInterval(sweep, cfg.sweepIntervalSec * 1000);
    persistTimer = setInterval(persist, cfg.persistIntervalSec * 1000);
    if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
    if (typeof persistTimer.unref === 'function') persistTimer.unref();
  });
}

export function stopDispatchWorkers() {
  if (sweepTimer) clearInterval(sweepTimer);
  if (persistTimer) clearInterval(persistTimer);
  sweepTimer = undefined;
  persistTimer = undefined;
}

async function tickSweep() {
  const cfg = await getDispatchConfig();
  // A pilot on a trip stays in the store through a GPS gap: dropping them would make them look free (idle) again.
  locationStore.sweepStale(cfg.locationTtlSec * 1000, Date.now(), (p) => p.status === 'on_ride');
  // Safety net: an offer whose deadline passed long ago (its loop crashed) must not keep a pilot unavailable.
  const freed = locationStore.releaseExpiredOffers();
  for (const id of freed) markDirty(id);
}

/**
 * Saves the positions that changed since the last run, in one bulk write. Never throws: a failed batch stays queued and
 * goes out with the next run (30 s later), using the pilot's newest position by then.
 */
export function persistPositions(): Promise<void> {
  return (running ??= savePositions().finally(() => {
    running = undefined;
  }));
}

async function savePositions(): Promise<void> {
  const batch = new Map<string, SavedPosition>();
  for (const id of dirty) {
    const p = locationStore.get(id) ?? unsaved.get(id);
    if (p) batch.set(id, p);
  }
  // Cleared before the write, so a ping that lands during it marks its pilot again for the next run.
  dirty.clear();
  unsaved.clear();
  if (!batch.size) return;
  try {
    await Pilot.bulkWrite(
      [...batch].map(([id, p]) => ({
        updateOne: {
          filter: { _id: id },
          update: {
            $set: {
              location: { type: 'Point', coordinates: [p.lng, p.lat] },
              lastLocationAt: new Date(p.updatedAt),
              h3Cell: p.cell,
            },
          },
        },
      })),
      { ordered: false },
    );
  } catch (err) {
    for (const [id, p] of batch) {
      dirty.add(id);
      unsaved.set(id, p);
    }
    log().warn({ err, pilots: batch.size }, 'pilot position save failed, will retry');
  }
}
