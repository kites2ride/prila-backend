import { loadEnv } from './config/env.js';
import { connectDb } from './lib/db.js';
import { safeError } from './lib/logSafe.js';
import { buildApp, type AppInstance } from './app.js';
import { shutdown } from './shutdown.js';
import { attachSocket } from './modules/socket/index.js';
import { startDispatch } from './modules/dispatch/index.js';
import { startRideSweeper } from './modules/rides/sweeper.js';
import { backfillRideIsActive } from './modules/rides/backfill.js';
import { backfillRiderLastRideAt } from './modules/nudges/backfill.js';
import { ensureDefaultNudgeRules } from './modules/nudges/defaults.js';
import { startNudgeCron } from './modules/nudges/service.js';
import { startCampaignScheduler } from './modules/push/scheduler.js';
import { migrateAnalyticsIndexes } from './modules/analytics/indexes.js';
import { seedServiceConfigs } from './modules/services/service.js';
import { ensureReferralSettings } from './modules/referrals/settings.js';
import { ensureLegalUrls } from './modules/app/legalDefaults.js';
import { ensureDefaultCoupons } from './modules/coupons/service.js';

/** Docker sends SIGKILL after its own grace period (10 s unless the compose file sets `stop_grace_period`). */
const SHUTDOWN_TIMEOUT_MS = 10_000;

/** MongoDB may start after this container (host reboot): keep trying for ~30 s before giving up. */
async function connectDbWithRetry(log: () => { error: (obj: unknown, msg?: string) => void }) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await connectDb();
      return;
    } catch (err) {
      if (attempt >= 6) throw err;
      log().error({ err, attempt }, 'MongoDB not reachable yet, retrying');
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
}

async function main() {
  const e = loadEnv();
  // Registered once the app logger exists (below). Until then fall back to stderr.
  let log: { error: (obj: unknown, msg?: string) => void } = {
    error: (obj, msg) => console.error(msg ?? 'unhandledRejection', safeError((obj as { err?: unknown })?.err)),
  };
  process.on('unhandledRejection', (reason) => {
    // Log loudly with context; the process keeps serving (a single bad socket event must not drop every ride).
    log.error({ err: reason }, 'unhandledRejection');
  });
  // After an uncaught exception the process state is unknown: log it and exit, the container restarts it.
  process.on('uncaughtException', (err) => {
    log.error({ err }, 'uncaughtException');
    process.exit(1);
  });
  let running: AppInstance | undefined;
  let stopping = false;
  const stop = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    running?.log.info({ signal }, 'shutting down');
    setTimeout(() => {
      log.error({ signal }, 'shutdown timed out, forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    shutdown(running).then(
      () => process.exit(0),
      (err: unknown) => {
        log.error({ err }, 'shutdown failed');
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  await connectDbWithRetry(() => log);
  await seedServiceConfigs();
  const app = await buildApp();
  log = app.log;
  running = app;
  await migrateAnalyticsIndexes().then(
    (dropped) => dropped.length && app.log.info({ dropped }, 'analytics indexes migrated'),
    (err: unknown) => app.log.warn({ err }, 'analytics index migration failed'),
  );
  await app.ready();
  await ensureReferralSettings();
  await ensureLegalUrls(app.log);
  await ensureDefaultCoupons(app.log);
  await backfillRideIsActive(app.log);
  await ensureDefaultNudgeRules();
  await backfillRiderLastRideAt(app.log);
  attachSocket(app);
  await startDispatch(app);
  startRideSweeper(app);
  startNudgeCron(app.log);
  startCampaignScheduler(app.log);
  await app.listen({ port: e.PORT, host: e.HOST });
  app.log.info(`Prila API listening on ${e.HOST}:${e.PORT}`);
}

main().catch((err) => {
  console.error(safeError(err));
  process.exit(1);
});
