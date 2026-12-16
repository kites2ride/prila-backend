import { Types } from 'mongoose';
import { AppError } from '../../lib/errors.js';
import { AdminAuditLog } from '../app/model.js';
import { Ride } from '../rides/model.js';
import { DeviceToken } from '../push/model.js';
import { FraudFlag, type FraudFlagStatus, type FraudFlagType } from './model.js';

/** Digits only, last 10 (drops +91 / 0 / spaces) so `+91 90000 00021` and `9000000021` compare equal. */
export function normalizePhone(p: string | null | undefined): string {
  const digits = (p ?? '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

const maskPhone = (p: string) => (p.length >= 4 ? `******${p.slice(-4)}` : '****');
export { maskPhone };

export type FlagInput = {
  type: FraudFlagType;
  riderId?: string | Types.ObjectId;
  pilotId?: string | Types.ObjectId;
  rideId?: string | Types.ObjectId;
  deviceId?: string;
  details?: Record<string, unknown>;
  dedupeKey?: string;
};

/** Never throws: a flag is evidence, and failing to write it must not break a ride, a login or a settlement. */
export async function recordFlag(input: FlagInput): Promise<boolean> {
  try {
    await FraudFlag.create(input);
    return true;
  } catch {
    return false; // duplicate dedupeKey (already flagged) or a transient write error
  }
}

/**
 * A device that is registered to a rider AND a pilot, or to two riders, is worth a look. Both directions are
 * flagged (whichever account registers second), one flag per pair + device.
 */
export async function checkSharedDevice(role: 'customer' | 'pilot', userId: string, deviceId: string) {
  const me = new Types.ObjectId(userId);
  const others = await DeviceToken.find({
    deviceId,
    $or: [{ userId: { $ne: me } }, { role: { $ne: role } }],
  })
    .select('userId role')
    .lean();
  const seen = new Set<string>();
  for (const o of others) {
    const key = `${o.role}:${String(o.userId)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const pair = [`${role}:${userId}`, key].sort().join('|');
    const riders = [role === 'customer' ? userId : null, o.role === 'customer' ? String(o.userId) : null].filter(
      (v): v is string => !!v,
    );
    const pilot = role === 'pilot' ? userId : o.role === 'pilot' ? String(o.userId) : undefined;
    await recordFlag({
      type: 'SHARED_DEVICE',
      riderId: riders[0],
      pilotId: pilot,
      deviceId,
      details: { accounts: [`${role}:${userId}`, key], riderIds: riders },
      dedupeKey: `shared_device:${deviceId}:${pair}`,
    });
  }
}

/**
 * True when one of this rider's devices was also used by ANOTHER rider account that has a completed ride:
 * the "new user" offer was already spent on this phone.
 */
export async function deviceReusedByRiderWithRide(riderId: string): Promise<boolean> {
  const me = new Types.ObjectId(riderId);
  const deviceIds = (await DeviceToken.distinct('deviceId', {
    userId: me,
    role: 'customer',
    deviceId: { $type: 'string' },
  })) as string[];
  if (!deviceIds.length) return false;
  const otherRiders = await DeviceToken.distinct('userId', {
    deviceId: { $in: deviceIds },
    role: 'customer',
    userId: { $ne: me },
  });
  if (!otherRiders.length) return false;
  return !!(await Ride.exists({ riderId: { $in: otherRiders }, status: { $in: ['completed', 'paid'] } }));
}

/* ───────────────────────── admin review ───────────────────────── */

export async function listFlags(q: { status?: FraudFlagStatus; type?: FraudFlagType; page: number; limit: number }) {
  const filter: Record<string, unknown> = {};
  if (q.status) filter.status = q.status;
  if (q.type) filter.type = q.type;
  const [items, total] = await Promise.all([
    FraudFlag.find(filter)
      .sort({ createdAt: -1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .lean(),
    FraudFlag.countDocuments(filter),
  ]);
  return { items, total, page: q.page, limit: q.limit };
}

export async function reviewFlag(
  actor: string,
  id: string,
  body: { status: Exclude<FraudFlagStatus, 'open'>; note?: string },
) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'Flag not found', 404);
  const before = await FraudFlag.findById(id).lean();
  if (!before) throw new AppError('NOT_FOUND', 'Flag not found', 404);
  const after = await FraudFlag.findByIdAndUpdate(
    id,
    { $set: { status: body.status, note: body.note, reviewedBy: actor, reviewedAt: new Date() } },
    { returnDocument: 'after' },
  ).lean();
  await AdminAuditLog.create({
    actor,
    action: 'fraud_flag_review',
    key: 'fraud',
    before: { status: before.status },
    after: { status: body.status },
    meta: { flagId: id, type: before.type },
  });
  return after;
}
