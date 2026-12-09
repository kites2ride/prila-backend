import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { Ride, RIDE_STATUSES } from '../rides/model.js';
import { Pilot, Rider } from './model.js';

export const COMPLETED = ['completed', 'paid'];
export const CANCELLED = ['cancelled_by_rider', 'cancelled_by_pilot', 'cancelled_by_system', 'no_pilot_found'];
const ACTIVE = RIDE_STATUSES.filter((s) => !COMPLETED.includes(s) && !CANCELLED.includes(s));

/** Status filter: a group (completed / active / cancelled) or one exact ride status. */
export const STATUS_FILTERS: Record<string, readonly string[]> = { completed: COMPLETED, active: ACTIVE, cancelled: CANCELLED };

export const riderRidesQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  status: z.enum(['completed', 'active', 'cancelled', ...RIDE_STATUSES]).optional(),
  serviceType: z.enum(['bike', 'auto', 'parcel', 'logistics']).optional(),
});

/** Ride counts for the riders on one Customers page: one grouped query, not one per row. */
export async function rideCountsByRider(riderIds: unknown[]): Promise<Map<string, number>> {
  if (!riderIds.length) return new Map();
  const rows = await Ride.aggregate<{ _id: Types.ObjectId; n: number }>([
    { $match: { riderId: { $in: riderIds.map((id) => new Types.ObjectId(String(id))) } } },
    { $group: { _id: '$riderId', n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.n]));
}

/** Admin: one customer's ride history with all-time totals (the totals ignore the table filters). */
export async function adminRiderRideHistory(riderId: string, q: z.infer<typeof riderRidesQuery>) {
  if (!Types.ObjectId.isValid(riderId)) throw new AppError('NOT_FOUND', 'Rider not found', 404);
  if (!(await Rider.exists({ _id: riderId }))) throw new AppError('NOT_FOUND', 'Rider not found', 404);
  const rid = new Types.ObjectId(riderId);

  const filter: Record<string, unknown> = { riderId: rid };
  if (q.status) filter.status = { $in: STATUS_FILTERS[q.status] ?? [q.status] };
  if (q.serviceType) filter.serviceType = q.serviceType;

  const [rows, total, agg] = await Promise.all([
    Ride.find(filter)
      .sort({ createdAt: -1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .select(
        'serviceType shakthiRequested status cancelReasonText cancelReasonCode createdAt pickup.address pickup.name drop.address drop.name fareTotalPaise fare.discountPaise paymentMethod pilotId timeline',
      )
      .lean(),
    Ride.countDocuments(filter),
    Ride.aggregate<{ totalRides: number; completedRides: number; cancelledRides: number; totalPaidPaise: number; lastRideAt: Date | null }>([
      { $match: { riderId: rid } },
      {
        $group: {
          _id: null,
          totalRides: { $sum: 1 },
          completedRides: { $sum: { $cond: [{ $in: ['$status', COMPLETED] }, 1, 0] } },
          cancelledRides: { $sum: { $cond: [{ $in: ['$status', CANCELLED] }, 1, 0] } },
          totalPaidPaise: { $sum: { $cond: [{ $in: ['$status', COMPLETED] }, { $ifNull: ['$fareTotalPaise', 0] }, 0] } },
          lastRideAt: { $max: '$createdAt' },
        },
      },
    ]),
  ]);

  const pilotIds = [...new Set(rows.map((r) => (r.pilotId ? String(r.pilotId) : '')).filter(Boolean))];
  const pilots = pilotIds.length ? await Pilot.find({ _id: { $in: pilotIds } }).select('name phone vehicleNumber').lean() : [];
  const pilotById = new Map(pilots.map((p) => [String(p._id), p]));

  const s = agg[0];
  return {
    summary: {
      totalRides: s?.totalRides ?? 0,
      completedRides: s?.completedRides ?? 0,
      cancelledRides: s?.cancelledRides ?? 0,
      totalPaidPaise: s?.totalPaidPaise ?? 0,
      lastRideAt: s?.lastRideAt ?? null,
    },
    rides: rows.map((r) => {
      const p = r.pilotId ? pilotById.get(String(r.pilotId)) : undefined;
      const done = COMPLETED.includes(r.status)
        ? [...(r.timeline ?? [])].reverse().find((t) => t.to === 'completed')?.at ?? null
        : null;
      return {
        _id: String(r._id),
        serviceType: r.serviceType,
        ...(r.shakthiRequested ? { isShakthi: true } : {}),
        status: r.status,
        cancelReason: CANCELLED.includes(r.status) ? (r.cancelReasonText ?? r.cancelReasonCode ?? null) : null,
        createdAt: (r as { createdAt?: Date }).createdAt ?? null,
        completedAt: done,
        pickupAddress: r.pickup?.address ?? r.pickup?.name ?? '',
        dropAddress: r.drop?.address ?? r.drop?.name ?? '',
        farePaise: r.fareTotalPaise ?? 0,
        finalFarePaise: r.fareTotalPaise ?? 0,
        discountPaise: r.fare?.discountPaise ?? 0,
        paymentMethod: r.paymentMethod ?? 'cash',
        pilot: p ? { id: String(p._id), name: p.name ?? null, phone: p.phone, vehicleNumber: p.vehicleNumber ?? null } : null,
      };
    }),
    pagination: { page: q.page, limit: q.limit, total, totalPages: Math.max(1, Math.ceil(total / q.limit)) },
  };
}
