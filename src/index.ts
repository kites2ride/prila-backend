import { loadEnv } from './config/env.js';
import { connectDb } from './lib/db.js';
import { buildApp } from './app.js';
import { attachSocket } from './modules/socket/index.js';
import { startDispatch } from './modules/dispatch/index.js';
import { startRideSweeper } from './modules/rides/sweeper.js';
import { startNudgeCron } from './modules/nudges/service.js';
import { startCampaignScheduler } from './modules/push/scheduler.js';
import { seedServiceConfigs } from './modules/services/service.js';
import { ensureDefaultCoupons } from './modules/coupons/service.js';

async function main() {
  const e = loadEnv();
  await connectDb();
  await seedServiceConfigs();
  const app = await buildApp();
  await app.ready();
  await ensureDefaultCoupons(app.log);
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
