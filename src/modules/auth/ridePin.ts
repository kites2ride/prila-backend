import { randomInt } from 'node:crypto';
import { Types } from 'mongoose';
import { AppError } from '../../lib/errors.js';
import { AdminAuditLog } from '../app/model.js';
import { Rider } from './model.js';

const WEAK = new Set(['1234', '4321', '0000', '1212', '2580']);

/** 4-digit code (1000–9999) that is not a repeated digit, a common sequence, or the tail of the phone number. */
export function generateRideCode(phone?: string | null): string {
  const tail = (phone ?? '').replace(/\D/g, '').slice(-4);
  for (;;) {
    const code = String(randomInt(1000, 10_000));
    if (/^(\d)\1{3}$/.test(code) || WEAK.has(code) || code === tail) continue;
    return code;
  }
}

/** The rider's fixed ride-start PIN. Created on first use; parallel first bookings settle on one value. */
export async function getOrCreateUserRidePin(user: { _id: unknown; phone?: string | null; ridePin?: string | null }): Promise<string> {
  if (user.ridePin) return user.ridePin;
  await Rider.updateOne(
    { _id: user._id, $or: [{ ridePin: { $exists: false } }, { ridePin: null }] },
    { $set: { ridePin: generateRideCode(user.phone) } },
  );
  const fresh = await Rider.findById(user._id).select('ridePin').lean();
  return fresh?.ridePin ?? generateRideCode(user.phone);
}

/** Ops override (admin route only): new fixed PIN, different from the current one. An active ride keeps its startOtp. */
export async function adminResetRideCode(actor: string, riderId: string): Promise<void> {
  if (!Types.ObjectId.isValid(riderId)) throw new AppError('NOT_FOUND', 'Rider not found', 404);
  const rider = await Rider.findById(riderId).select('phone ridePin').lean();
  if (!rider) throw new AppError('NOT_FOUND', 'Rider not found', 404);
  let next = generateRideCode(rider.phone);
  while (next === rider.ridePin) next = generateRideCode(rider.phone);
  await Rider.updateOne({ _id: riderId }, { $set: { ridePin: next } });
  // The PIN itself is never written to the log.
  await AdminAuditLog.create({ actor, action: 'rider.ride_pin_reset', key: 'rider', meta: { riderId } });
}
