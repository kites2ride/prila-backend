import { Ride } from './model.js';
import { ACTIVE_RIDER_STATUSES } from './stateMachine.js';

/**
 * Rides created before `isActive` existed have no flag, so the one-live-ride unique indexes cannot see them.
 * Flag the ones that are live right now. Only live statuses need it (a missing flag already means "not active"),
 * so this is a small indexed query. Updated one by one: if legacy data already holds two live rides for one rider
 * or pilot, the unique index refuses the second and it is reported instead of aborting the whole start-up.
 */
export async function backfillRideIsActive(
  log: { warn: (o: unknown, m?: string) => void; info: (o: unknown, m?: string) => void } = console as never,
): Promise<{ flagged: number; conflicts: string[] }> {
  await Ride.init(); // make sure the unique indexes exist before flagging
  const rows = await Ride.find({ status: { $in: ACTIVE_RIDER_STATUSES }, isActive: { $ne: true } })
    .select('_id')
    .lean();
  let flagged = 0;
  const conflicts: string[] = [];
  for (const r of rows) {
    try {
      await Ride.updateOne({ _id: r._id }, { $set: { isActive: true } });
      flagged += 1;
    } catch (err) {
      if ((err as { code?: number }).code === 11000) conflicts.push(String(r._id));
      else throw err;
    }
  }
  if (conflicts.length) log.warn({ conflicts }, 'ride isActive backfill: duplicate live rides left unflagged, resolve by hand');
  if (flagged) log.info({ flagged }, 'ride isActive backfill done');
  return { flagged, conflicts };
}
