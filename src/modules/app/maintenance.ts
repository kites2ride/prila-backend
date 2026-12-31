import { configCache } from '../../lib/cache.js';
import { AppError } from '../../lib/errors.js';
import { ConfigSingleton } from './model.js';

/**
 * Maintenance-mode draining. While the admin `maintenance` config is on, nothing NEW starts (booking, a pilot
 * going online, a new dispatch search / offer batch), but everything an already-live ride needs keeps working
 * (status, GPS, arrived, start, complete, cancel, SOS, chat, rating) so ongoing trips finish. A pilot without a live
 * ride can still go offline.
 */
export const MAINTENANCE_CACHE_KEY = 'maintenance:state';
/** Short on purpose: other API processes see an admin flip within a few seconds (this process: immediately). */
const TTL_MS = 5_000;
const DEFAULT_MESSAGE = 'Prila is under maintenance right now. Please try again in a little while.';

export type MaintenanceState = { enabled: boolean; message: string | null };

/** Current maintenance switch + the admin's message. At most one small DB read per process every 5 s. */
export async function getMaintenanceState(): Promise<MaintenanceState> {
  const hit = configCache.get<MaintenanceState>(MAINTENANCE_CACHE_KEY);
  if (hit) return hit;
  const doc = await ConfigSingleton.findOne({ key: 'maintenance' }).select('value').lean();
  const v = (doc?.value ?? {}) as { enabled?: unknown; message?: unknown };
  const message = typeof v.message === 'string' && v.message.trim() ? v.message.trim() : null;
  const state: MaintenanceState = { enabled: v.enabled === true, message };
  configCache.set(MAINTENANCE_CACHE_KEY, state, TTL_MS);
  return state;
}

export async function isMaintenanceOn(): Promise<boolean> {
  return (await getMaintenanceState()).enabled;
}

/** 503 MAINTENANCE_MODE (with the admin's message) when maintenance is on; no-op otherwise. */
export async function assertNotInMaintenance(): Promise<void> {
  const s = await getMaintenanceState();
  if (s.enabled) throw new AppError('MAINTENANCE_MODE', s.message ?? DEFAULT_MESSAGE, 503);
}
