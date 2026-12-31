import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { Pilot, Rider } from '../auth/model.js';
import { CANCELLED, COMPLETED, STATUS_FILTERS } from '../auth/riderRideHistory.js';
import { Ride, RIDE_STATUSES } from '../rides/model.js';

export const pilotRidesQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  status: z.enum(['completed', 'active', 'cancelled', ...RIDE_STATUSES]).optional(),
  serviceType: z.enum(['bike', 'auto', 'parcel', 'logistics']).optional(),
  paymentMethod: z.enum(['cash', 'upi']).optional(),
});

/** Ride counts for the pilots on one page: one grouped query, not one per row. */
export async function pilotRideCounts(pilotIds: unknown[]): Promise<Map<string, number>> {
  if (!pilotIds.length) return new Map();
  const rows = await Ride.aggregate<{ _id: Types.ObjectId; n: number }>([
    { $match: { pilotId: { $in: pilotIds.map((id) => new Types.ObjectId(String(id))) } } },
    { $group: { _id: '$pilotId', n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.n]));
}

/**
 * Admin: one pilot's rides. Totals are all-time and ignore the filters. Earnings = `pilotNetPaise`,
 * platform fee = `commissionPaise` (commission + platform fee, as settled), both set when the trip completes.
 * A ride the pilot cancelled after accepting goes back to searching, so it only shows here if no one else took it.
 */
export async function adminPilotRideHistory(pilotId: string, q: z.infer<typeof pilotRidesQuery>) {
  if (!Types.ObjectId.isValid(pilotId)) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  if (!(await Pilot.exists({ _id: pilotId }))) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  const pid = new Types.ObjectId(pilotId);

  const filter: Record<string, unknown> = { pilotId: pid };
  if (q.status) filter.status = { $in: STATUS_FILTERS[q.status] ?? [q.status] };
  if (q.serviceType) filter.serviceType = q.serviceType;
  if (q.paymentMethod) filter.paymentMethod = q.paymentMethod;

  const done = (v: unknown) => ({ $cond: [{ $in: ['$status', COMPLETED] }, v, 0] });
  const [rows, total, agg] = await Promise.all([
    Ride.find(filter)
      .sort({ createdAt: -1, _id: -1 }) // `_id` breaks ties, so no ride repeats or goes missing between pages
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .select(
        'serviceType shakthiRequested status cancelReasonText cancelReasonCode createdAt pickup.address pickup.name drop.address drop.name fareTotalPaise pilotNetPaise commissionPaise paymentMethod riderId pilotRating timeline',
      )
      .lean(),
    Ride.countDocuments(filter),
    Ride.aggregate<Record<string, number | Date | null>>([
      { $match: { pilotId: pid } },
      {
        $group: {
          _id: null,
          totalRides: { $sum: 1 },
          completedRides: { $sum: done(1) },
          cancelledRides: { $sum: { $cond: [{ $in: ['$status', CANCELLED] }, 1, 0] } },
          pilotCancelledRides: { $sum: { $cond: [{ $eq: ['$status', 'cancelled_by_pilot'] }, 1, 0] } },
          totalFarePaise: { $sum: done({ $ifNull: ['$fareTotalPaise', 0] }) },
          totalPilotEarningsPaise: { $sum: done({ $ifNull: ['$pilotNetPaise', 0] }) },
          totalPlatformFeePaise: { $sum: done({ $ifNull: ['$commissionPaise', 0] }) },
          lastRideAt: { $max: '$createdAt' },
        },
      },
    ]),
  ]);

  const riderIds = [...new Set(rows.map((r) => String(r.riderId)))];
  const riders = riderIds.length ? await Rider.find({ _id: { $in: riderIds } }).select('name phone').lean() : [];
  const riderById = new Map(riders.map((r) => [String(r._id), r]));

  const s = agg[0];
  const n = (k: string) => (s?.[k] as number | undefined) ?? 0;
  return {
    summary: {
      totalRides: n('totalRides'),
      completedRides: n('completedRides'),
      cancelledRides: n('cancelledRides'),
      pilotCancelledRides: n('pilotCancelledRides'),
      totalFarePaise: n('totalFarePaise'),
      totalPilotEarningsPaise: n('totalPilotEarningsPaise'),
      totalPlatformFeePaise: n('totalPlatformFeePaise'),
      lastRideAt: (s?.lastRideAt as Date | null | undefined) ?? null,
    },
    rides: rows.map((r) => {
      const rider = riderById.get(String(r.riderId));
      const isDone = COMPLETED.includes(r.status);
      const cancelled = CANCELLED.includes(r.status);
      return {
        _id: String(r._id),
        serviceType: r.serviceType,
        ...(r.shakthiRequested ? { isShakthi: true } : {}),
        status: r.status,
        cancelReason: cancelled ? (r.cancelReasonText ?? r.cancelReasonCode ?? null) : null,
        cancelledBy: r.status.startsWith('cancelled_by_') ? r.status.slice('cancelled_by_'.length) : null,
        createdAt: (r as { createdAt?: Date }).createdAt ?? null,
        completedAt: isDone ? ([...(r.timeline ?? [])].reverse().find((t) => t.to === 'completed')?.at ?? null) : null,
        pickupAddress: r.pickup?.address ?? r.pickup?.name ?? '',
        dropAddress: r.drop?.address ?? r.drop?.name ?? '',
        farePaise: r.fareTotalPaise ?? 0,
        finalFarePaise: r.fareTotalPaise ?? 0,
        pilotEarningPaise: isDone ? (r.pilotNetPaise ?? null) : null,
        platformFeePaise: isDone ? (r.commissionPaise ?? null) : null,
        paymentMethod: r.paymentMethod ?? 'cash',
        rating: r.pilotRating ?? null,
        rider: rider ? { id: String(rider._id), name: rider.name ?? null, phone: rider.phone } : null,
      };
    }),
    pagination: { page: q.page, limit: q.limit, total, totalPages: Math.max(1, Math.ceil(total / q.limit)) },
  };
}
