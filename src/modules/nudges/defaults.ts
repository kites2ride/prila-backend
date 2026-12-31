import { NudgeRule } from './model.js';

/** Copy is ride-availability only: no discounts, money or promo claims. */
export const DEFAULT_NUDGE_RULES = [
  {
    code: 'IDLE_PILOT',
    title: 'Riders are nearby',
    body: 'Stay online — demand is picking up in your area.',
    audience: 'pilot',
    trigger: 'idle_pilot_online',
    threshold: 30,
  },
  {
    code: 'RIDER_COMEBACK',
    title: 'Need a ride today?',
    body: "Prila Captains are nearby whenever you're ready to head out.",
    audience: 'rider',
    trigger: 'rider_inactive_days',
    threshold: 7,
    deepLink: 'prila://home',
  },
  {
    code: 'WELCOME_24H_NO_RIDE',
    title: 'Your first Prila ride is waiting',
    body: 'Book a quick Bike or Auto ride in minutes.',
    audience: 'rider',
    trigger: 'rider_no_ride_24h',
    threshold: 24,
    deepLink: 'prila://home',
  },
  {
    code: 'ABANDONED_SEARCH_CHECK',
    title: 'Still heading to {dropName}?',
    body: "Prila Captains are available nearby whenever you're ready.",
    audience: 'rider',
    trigger: 'abandoned_search',
    threshold: 20,
    deepLink: 'prila://home',
  },
] as const;

/**
 * Adds any missing default rule, switched OFF. Runs at every start-up and from the seed script. Everything is
 * written ONLY on first insert, so an existing rule keeps its toggle and wording.
 */
export async function ensureDefaultNudgeRules(): Promise<void> {
  for (const rule of DEFAULT_NUDGE_RULES) {
    try {
      await NudgeRule.updateOne({ code: rule.code }, { $setOnInsert: { ...rule, enabled: false } }, { upsert: true });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err; // another instance inserted it first
    }
  }
}
