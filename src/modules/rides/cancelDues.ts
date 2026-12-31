import { Types } from 'mongoose';
import { AppError } from '../../lib/errors.js';
import { AdminAuditLog } from '../app/model.js';
import { getCustomerOfferConfig } from '../app/service.js';
import { Ride } from './model.js';

/**
 * Late-cancel fees, collected with the rider's next trip. Off unless ops turns on `collectCancelFees`
 * (`app_config_customer`): with the switch off no fee becomes due and none is added to a fare.
 *
 * The state lives on the CANCELLED ride (`cancelFeeStatus`):
 *   due -> billed (inside the fare of ride `cancelFeeRideId`) -> collected
 *   due -> waived (admin)
 * Nothing has to be undone when the next ride never happens: a fee billed on a ride that was cancelled or found no
 * pilot counts as open again.
 */

/** Rides that ended without the rider paying. */
const NOT_PAID_STATUSES = ['cancelled_by_rider', 'cancelled_by_pilot', 'cancelled_by_system', 'no_pilot_found'];
/** A booking that stopped half-way leaves a fee billed on a ride that was never created. */
const LOST_BOOKING_MS = 10 * 60_000;
/** Fees added to one trip at most. */
const MAX_FEES_PER_TRIP = 20;

/** The rider's earlier cancellation fees inside this ride's fare (paise). Prila's money, never the pilot's. */
export const cancelDuesOf = (ride: { fare?: { cancelDuesPaise?: number | null } | null }): number =>
  Math.max(0, ride.fare?.cancelDuesPaise ?? 0);

/** Fields for the cancel write: the fee becomes due only while the switch is on. */
export async function cancelDueFields(feePaise: number): Promise<{ cancelFeeStatus?: 'due' }> {
  if (feePaise <= 0 || !(await getCustomerOfferConfig()).collectCancelFees) return {};
  return { cancelFeeStatus: 'due' };
}

/** `cancelled_by_rider` lets this use the riderId + status index; only those rides can carry a fee. */
const feeRides = (riderId: string | Types.ObjectId) => ({ riderId: new Types.ObjectId(String(riderId)), status: 'cancelled_by_rider' as const });

async function openFees(riderId: string) {
  if (!(await getCustomerOfferConfig()).collectCancelFees) return [];
  const rows = await Ride.find({ ...feeRides(riderId), cancelFeeStatus: { $in: ['due', 'billed'] } })
    .select('cancellationFeePaise cancelFeeStatus cancelFeeRideId cancelFeeBilledAt')
    .sort({ createdAt: 1 })
    .limit(MAX_FEES_PER_TRIP)
    .lean();
  const carrierIds = rows.filter((r) => r.cancelFeeStatus === 'billed').map((r) => r.cancelFeeRideId);
  const carriers = carrierIds.length ? await Ride.find({ _id: { $in: carrierIds } }).select('status').lean() : [];
  const statusOf = new Map(carriers.map((c) => [String(c._id), c.status as string]));
  return rows.filter((r) => {
    if ((r.cancellationFeePaise ?? 0) <= 0) return false;
    if (r.cancelFeeStatus === 'due') return true;
    const status = statusOf.get(String(r.cancelFeeRideId));
    if (status) return NOT_PAID_STATUSES.includes(status);
    return !r.cancelFeeBilledAt || Date.now() - r.cancelFeeBilledAt.getTime() > LOST_BOOKING_MS;
  });
}

/** What the next trip will carry (paise). Never blocks an estimate. */
export async function cancelDuesFor(riderId: string): Promise<number> {
  try {
    return (await openFees(riderId)).reduce((sum, r) => sum + (r.cancellationFeePaise ?? 0), 0);
  } catch {
    return 0;
  }
}

/** Moves the rider's open fees onto the ride being booked. Each fee moves once, also with parallel bookings. */
export async function billCancelDues(riderId: string, rideId: Types.ObjectId): Promise<number> {
  try {
    let total = 0;
    for (const fee of await openFees(riderId)) {
      const moved = await Ride.updateOne(
        { _id: fee._id, cancelFeeStatus: fee.cancelFeeStatus, cancelFeeRideId: fee.cancelFeeRideId ?? null },
        { $set: { cancelFeeStatus: 'billed', cancelFeeRideId: rideId, cancelFeeBilledAt: new Date() } },
        { timestamps: false },
      );
      if (moved.modifiedCount) total += fee.cancellationFeePaise ?? 0;
    }
    return total;
  } catch {
    await releaseCancelDues(riderId, rideId).catch(() => undefined);
    return 0; // the booking matters more than an old fee
  }
}

/** The ride that carried the fees was not paid (or never created): they are due again. */
export async function releaseCancelDues(riderId: string | Types.ObjectId, rideId: string | Types.ObjectId) {
  await Ride.updateMany(
    { ...feeRides(riderId), cancelFeeRideId: new Types.ObjectId(String(rideId)), cancelFeeStatus: 'billed' },
    { $set: { cancelFeeStatus: 'due', cancelFeeRideId: null } },
    { timestamps: false },
  );
}

/** The rider paid the ride that carried the fees. */
export async function markCancelDuesCollected(riderId: string | Types.ObjectId, rideId: string | Types.ObjectId) {
  await Ride.updateMany(
    { ...feeRides(riderId), cancelFeeRideId: new Types.ObjectId(String(rideId)), cancelFeeStatus: 'billed' },
    { $set: { cancelFeeStatus: 'collected' } },
    { timestamps: false },
  );
}

/** A re-opened search keeps only the fees still billed on it: another ride may have taken them in between. */
export async function syncCancelDues(rideId: string) {
  const ride = await Ride.findById(rideId).select('riderId fare.cancelDuesPaise').lean();
  const booked = ride ? cancelDuesOf(ride) : 0;
  if (!ride || booked <= 0) return;
  const held = await Ride.find({ ...feeRides(ride.riderId), cancelFeeRideId: ride._id, cancelFeeStatus: 'billed' })
    .select('cancellationFeePaise')
    .lean();
  const gone = booked - held.reduce((sum, r) => sum + (r.cancellationFeePaise ?? 0), 0);
  if (gone <= 0) return;
  await Ride.updateOne(
    { _id: rideId, 'fare.cancelDuesPaise': booked },
    { $inc: { fareTotalPaise: -gone, 'fare.totalPaise': -gone, 'fare.cancelDuesPaise': -gone } },
  );
}

/** Admin forgives a late-cancel fee that is not part of a trip yet. */
export async function waiveCancelFee(actor: string, rideId: string, note: string) {
  const ride = await Ride.findById(rideId).select('riderId cancellationFeePaise cancelFeeStatus cancelFeeRideId').lean();
  if (!ride) throw new AppError('NOT_FOUND', 'Ride not found', 404);
  if (ride.cancelFeeStatus === 'waived') return; // same answer for a double click
  const carrier = ride.cancelFeeStatus === 'billed' ? await Ride.findById(ride.cancelFeeRideId).select('status').lean() : null;
  if (carrier && !NOT_PAID_STATUSES.includes(carrier.status)) {
    throw new AppError('CONFLICT', 'This fee is already part of the rider\'s next trip.', 409);
  }
  const open = ride.cancelFeeStatus === 'due' || ride.cancelFeeStatus === 'billed';
  const updated = open
    ? await Ride.updateOne(
        { _id: rideId, cancelFeeStatus: ride.cancelFeeStatus, cancelFeeRideId: ride.cancelFeeRideId ?? null },
        { $set: { cancelFeeStatus: 'waived' } },
        { timestamps: false },
      )
    : null;
  if (!updated?.modifiedCount) throw new AppError('CONFLICT', 'There is no open cancellation fee on this ride.', 409);
  await AdminAuditLog.create({
    actor,
    action: 'ride.cancel_fee_waive',
    key: 'ride',
    before: { cancelFeeStatus: ride.cancelFeeStatus },
    after: { cancelFeeStatus: 'waived' },
    meta: { rideId, riderId: String(ride.riderId), feePaise: ride.cancellationFeePaise ?? 0, note },
  });
}
