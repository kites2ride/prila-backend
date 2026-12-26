import { loadEnv } from './config/env.js';
import { connectDb } from './lib/db.js';
import { buildApp } from './app.js';
import { attachSocket } from './modules/socket/index.js';
import { startDispatch } from './modules/dispatch/index.js';
import { startRideSweeper } from './modules/rides/sweeper.js';
import { backfillRideIsActive } from './modules/rides/backfill.js';
import { startNudgeCron } from './modules/nudges/service.js';
import { startCampaignScheduler } from './modules/push/scheduler.js';
import { seedServiceConfigs } from './modules/services/service.js';
import { ensureReferralSettings } from './modules/referrals/settings.js';
import { ensureLegalUrls } from './modules/app/legalDefaults.js';
import { ensureDefaultCoupons } from './modules/coupons/service.js';

async function main() {
  const e = loadEnv();
  // Registered once the app logger exists (below). Until then fall back to stderr.
  let log: { error: (obj: unknown, msg?: string) => void } = {
    error: (obj, msg) => console.error(msg ?? 'unhandledRejection', obj),
  };
  process.on('unhandledRejection', (reason) => {
    // Log loudly with context; the process keeps serving (a single bad socket event must not drop every ride).
    log.error({ err: reason }, 'unhandledRejection');
  });
  await connectDb();
  await seedServiceConfigs();
  const app = await buildApp();
  log = app.log;
  await app.ready();
  await ensureReferralSettings();
  await ensureLegalUrls(app.log);
  await ensureDefaultCoupons(app.log);
  await backfillRideIsActive(app.log);
  attachSocket(app);
  await startDispatch(app);
  startRideSweeper(app);
  startNudgeCron(app.log);
  startCampaignScheduler(app.log);
  await app.listen({ port: e.PORT, host: e.HOST });
  app.log.info(`Prila API listening on ${e.HOST}:${e.PORT}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
