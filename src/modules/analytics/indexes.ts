import { AnalyticsEvent } from './model.js';

/** Declared once, never used by any query. */
const UNUSED = ['userId_1', 'sessionId_1'];

/**
 * Brings an existing database in line with the schema. Mongoose only ever adds indexes, and MongoDB refuses to add the
 * 90-day TTL while the old plain `at_1` index exists, so the old ones are dropped here first. Does nothing once done.
 */
export async function migrateAnalyticsIndexes(): Promise<string[]> {
  await AnalyticsEvent.init().catch(() => undefined); // the start-up index build fails on the old `at_1`; retried below
  const existing = await AnalyticsEvent.collection.indexes();
  const stale = existing.filter((i) => UNUSED.includes(i.name!) || (i.name === 'at_1' && i.expireAfterSeconds === undefined));
  for (const i of stale) await AnalyticsEvent.collection.dropIndex(i.name!);
  await AnalyticsEvent.createIndexes();
  return stale.map((i) => i.name!);
}
