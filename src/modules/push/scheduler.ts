import type { FastifyBaseLogger } from 'fastify';
import cron, { type ScheduledTask } from 'node-cron';
import { dispatchDueCampaigns } from './notificationService.js';

let started = false;
let task: ScheduledTask | undefined;

/** Odd minutes only, so it never lines up with the nudge cron (7, 22, 37, 52) or with :00/:15/:30/:45. */
export const CAMPAIGN_CRON = '1-59/2 * * * *';

/**
 * Sends scheduled admin broadcasts when they come due. Latency is at most ~2 minutes after the chosen time.
 * `noOverlap` skips a tick while the previous one is still sending, and `dispatchDueCampaigns` claims every
 * row atomically, so a campaign can never go out twice.
 */
export function startCampaignScheduler(log: FastifyBaseLogger) {
  if (started) return;
  started = true;
  task = cron.schedule(
    CAMPAIGN_CRON,
    () => {
      void dispatchDueCampaigns()
        .then((r) => {
          if (r.due) log.info(r, 'scheduled campaigns tick');
        })
        .catch((err) => log.warn({ err }, 'campaign scheduler failed'));
    },
    { timezone: 'Asia/Kolkata', noOverlap: true },
  );
  log.info({ schedule: CAMPAIGN_CRON, tz: 'Asia/Kolkata' }, 'Campaign scheduler started');
}

export async function stopCampaignScheduler(): Promise<void> {
  await task?.stop();
  task = undefined;
  started = false;
}
