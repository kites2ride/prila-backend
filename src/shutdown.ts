import type { AppInstance } from './app.js';
import { disconnectDb } from './lib/db.js';
import { persistPositions, stopDispatchWorkers } from './modules/dispatch/index.js';
import { stopNudgeCron } from './modules/nudges/service.js';
import { stopCampaignScheduler } from './modules/push/scheduler.js';
import { stopRideSweeper } from './modules/rides/sweeper.js';

/**
 * Clean stop for a deploy: no new background work, no new connections, running requests finish, live sockets are closed
 * (the apps reconnect to the new container), the last pilot positions are saved, then MongoDB is closed.
 */
export async function shutdown(app?: AppInstance): Promise<void> {
  stopRideSweeper();
  stopDispatchWorkers();
  await Promise.all([stopNudgeCron(), stopCampaignScheduler()]);
  if (app) {
    // `app.close()` waits for every connection to end, so the sockets must be closed at the same time.
    const closed = app.close();
    // A proxy keeps its connection open after the last response; without this the stop waits for the keep-alive timeout.
    const reaper = setInterval(() => app.server.closeIdleConnections(), 200);
    await app.io?.close();
    await closed;
    clearInterval(reaper);
  }
  await persistPositions();
  await disconnectDb();
}
