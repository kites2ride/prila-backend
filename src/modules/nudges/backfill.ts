import { Rider } from '../auth/model.js';
import { Ride } from '../rides/model.js';

const BATCH = 1000;

/**
 * Riders created before `lastRideAt` existed have no such field. Fill it from their rides (null = never booked), so
 * each rider is handled once and later start-ups find nothing to do. Ride lookups use the { riderId, createdAt } index.
 */
export async function backfillRiderLastRideAt(log: { info: (o: unknown, m?: string) => void }): Promise<number> {
  let filled = 0;
  for (;;) {
    const riders = await Rider.find({ lastRideAt: { $exists: false } }).limit(BATCH).select('_id').lean();
    if (!riders.length) break;
    const last = await Ride.aggregate<{ _id: unknown; at: Date }>([
      { $match: { riderId: { $in: riders.map((r) => r._id) } } },
      { $group: { _id: '$riderId', at: { $max: '$createdAt' } } },
    ]);
    const byRider = new Map(last.map((l) => [String(l._id), l.at]));
    await Rider.bulkWrite(
      riders.map((r) => ({
        updateOne: {
          // Still missing: a booking made meanwhile has already written the newer date.
          filter: { _id: r._id, lastRideAt: { $exists: false } },
          update: { $set: { lastRideAt: byRider.get(String(r._id)) ?? null } },
          timestamps: false,
        },
      })),
      { ordered: false },
    );
    filled += riders.length;
  }
  if (filled) log.info({ filled }, 'rider lastRideAt backfill done');
  return filled;
}
