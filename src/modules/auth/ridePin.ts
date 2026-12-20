import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { Types } from 'mongoose';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { decryptSecret, encryptSecret } from '../../lib/secretBox.js';
import { AdminAuditLog } from '../app/model.js';
import { getCustomerOfferConfig } from '../app/service.js';
import { Ride } from '../rides/model.js';
import { Rider } from './model.js';

/** Wrong start-PIN guesses allowed per ride before the start endpoint locks (429 PIN_ATTEMPTS_EXCEEDED). */
export const MAX_START_PIN_ATTEMPTS = 5;

const HASH_PREFIX = 'v2:';

/** Server key for PIN hashes: RIDE_PIN_HMAC_KEY, else a domain-separated derivative of JWT_SECRET (never the raw secret). */
function pinKey(): Buffer {
  const e = env();
  if (e.RIDE_PIN_HMAC_KEY) return Buffer.from(e.RIDE_PIN_HMAC_KEY, 'utf8');
  return createHmac('sha256', e.JWT_SECRET).update('prila:ride-pin:v1').digest();
}

/** HMAC-SHA256(serverKey, riderId:pin), tagged `v2:`. Bound to the rider so equal PINs never share a hash. */
export function hashRidePin(riderId: string, pin: string): string {
  return HASH_PREFIX + createHmac('sha256', pinKey()).update(`${riderId}:${pin}`).digest('hex');
}

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Checks a PIN against a stored ride hash. Rides booked before the HMAC change carry an unsalted SHA-256 hex
 * digest: still accepted so in-flight rides finish, and they age out as soon as those rides start (no data migration).
 */
export function verifyRidePin(riderId: string, pin: string, stored: string | null | undefined): boolean {
  if (!stored) return false;
  if (stored.startsWith(HASH_PREFIX)) return safeEq(stored, hashRidePin(riderId, pin));
  return safeEq(stored, createHash('sha256').update(pin).digest('hex'));
}

const PIN_BOX = { derivedFallback: 'prila:ride-pin-enc:v1' } as const;

/** AES-256-GCM envelope (`v1.iv.tag.ct`) for the PIN stored on the Rider document. */
export function encryptRidePin(pin: string): string {
  return encryptSecret(pin, PIN_BOX);
}

/** Reads a stored rider PIN. Legacy plaintext 4-digit values are returned as-is until the rider regenerates. */
export function decryptRidePin(stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (/^\d{4}$/.test(stored)) return stored;
  try {
    return decryptSecret(stored, PIN_BOX);
  } catch {
    return null;
  }
}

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
  const existing = decryptRidePin(user.ridePin);
  if (existing) return existing;
  await Rider.updateOne(
    { _id: user._id, $or: [{ ridePin: { $exists: false } }, { ridePin: null }] },
    { $set: { ridePin: encryptRidePin(generateRideCode(user.phone)) } },
  );
  const fresh = await Rider.findById(user._id).select('ridePin').lean();
  return decryptRidePin(fresh?.ridePin) ?? generateRideCode(user.phone);
}

/** The signed-in rider's own PIN, decrypted. Only ever called for the authenticated rider's id. */
export async function getRiderRidePin(riderId: string): Promise<string> {
  if (!Types.ObjectId.isValid(riderId)) throw new AppError('NOT_FOUND', 'Rider not found', 404);
  const rider = await Rider.findById(riderId).select('phone ridePin').lean();
  if (!rider) throw new AppError('NOT_FOUND', 'Rider not found', 404);
  return getOrCreateUserRidePin(rider);
}

/** Ops override (admin route only): new fixed PIN, different from the current one. An active ride keeps its startOtp. */
export async function adminResetRideCode(actor: string, riderId: string): Promise<void> {
  if (!Types.ObjectId.isValid(riderId)) throw new AppError('NOT_FOUND', 'Rider not found', 404);
  const rider = await Rider.findById(riderId).select('phone ridePin').lean();
  if (!rider) throw new AppError('NOT_FOUND', 'Rider not found', 404);
  let next = generateRideCode(rider.phone);
  const current = decryptRidePin(rider.ridePin);
  while (next === current) next = generateRideCode(rider.phone);
  await Rider.updateOne({ _id: riderId }, { $set: { ridePin: encryptRidePin(next) } });
  // The PIN itself is never written to the log.
  await AdminAuditLog.create({ actor, action: 'rider.ride_pin_reset', key: 'rider', meta: { riderId } });
}

const PRE_START = ['requested', 'searching', 'pilot_assigned', 'pilot_arriving', 'pilot_arrived'];

/**
 * Rider-initiated rotation (Shakthi / "someone knows my PIN"). Issues a new fixed PIN different from the current one.
 * A ride that has not started yet is re-keyed to the new PIN too and its failed-attempt counter reset, so a leaked
 * PIN stops working immediately. Returns the new PIN (shown only to its owner).
 */
export async function regenerateRiderRidePin(riderId: string): Promise<{ ridePin: string; rideUpdated: boolean; rideId: string | null }> {
  if (!Types.ObjectId.isValid(riderId)) throw new AppError('NOT_FOUND', 'Rider not found', 404);
  const rider = await Rider.findById(riderId).select('phone ridePin status').lean();
  if (!rider) throw new AppError('NOT_FOUND', 'Rider not found', 404);
  let next = generateRideCode(rider.phone);
  const current = decryptRidePin(rider.ridePin);
  while (next === current) next = generateRideCode(rider.phone);
  await Rider.updateOne({ _id: riderId }, { $set: { ridePin: encryptRidePin(next) } });

  const offers = await getCustomerOfferConfig();
  const ridePin = offers.differentRideOtpPerRide ? generateRideCode() : next;
  const ride = (await Ride.findOneAndUpdate(
    { riderId: new Types.ObjectId(riderId), status: { $in: PRE_START } } as never,
    { $set: { startOtpHash: hashRidePin(riderId, ridePin), startOtpHint: ridePin, startOtpAttempts: 0 } },
    { new: true },
  )) as { _id: unknown; startOtpHint?: string | null } | null;
  return { ridePin: ride?.startOtpHint ?? next, rideUpdated: Boolean(ride), rideId: ride ? String(ride._id) : null };
}
