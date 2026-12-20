import type { FastifyInstance } from 'fastify';
import { Types } from 'mongoose';
import { AppError } from '../../lib/errors.js';
import { AdminAuditLog, City } from '../app/model.js';
import { Pilot, Rider } from '../auth/model.js';
import { getDispatchConfig } from '../dispatch/config.js';
import { locationStore } from '../dispatch/locationStore.js';
import { markPilotOffline } from '../dispatch/intake.js';
import { SafetyAlert } from '../sos/model.js';

export const SHAKTHI_VEHICLES = ['bike', 'auto'] as const;
export const SHAKTHI_MISMATCH_STRIKE_LIMIT = 2;

/* ───────────────────────── rider eligibility + availability ───────────────────────── */

/** Strict server-side gate for a Shakthi booking: city switched on, a woman, not blocked. 403 otherwise. */
export async function assertShakthiEligible(riderId: string, cityId: string, serviceType: string) {
  if (!(SHAKTHI_VEHICLES as readonly string[]).includes(serviceType)) {
    throw new AppError('SHAKTHI_INELIGIBLE', 'Prila Shakthi is available for Bike and Auto only', 400);
  }
  const [city, rider] = await Promise.all([
    City.findById(cityId).select('shakthiEnabled').lean(),
    Rider.findById(riderId).select('gender shakthiBlocked').lean(),
  ]);
  if (city?.shakthiEnabled !== true) {
    throw new AppError('SHAKTHI_UNAVAILABLE', 'Prila Shakthi is not available in this city yet', 403);
  }
  if (rider?.gender !== 'female') {
    throw new AppError('SHAKTHI_INELIGIBLE', 'Prila Shakthi is for women riders', 403);
  }
  if (rider.shakthiBlocked === true) {
    throw new AppError('SHAKTHI_BLOCKED', 'Prila Shakthi is not available on this account. Contact support.', 403);
  }
}

/** Whether Shakthi rows should be shown for this rider in this city (estimate response). */
export async function shakthiVisibleTo(riderId: string, cityId: string) {
  const [city, rider] = await Promise.all([
    City.findById(cityId).select('shakthiEnabled').lean(),
    Rider.findById(riderId).select('gender shakthiBlocked').lean(),
  ]);
  return city?.shakthiEnabled === true && rider?.gender === 'female' && rider.shakthiBlocked !== true;
}

/**
 * At least one online, unpaused, KYC-approved, fresh female pilot per vehicle type in this city.
 * Reads the in-memory LocationStore only (same source as dispatch).
 */
export async function shakthiAvailability(cityId: string, now = Date.now()) {
  const ttlMs = (await getDispatchConfig()).locationTtlSec * 1000;
  const out: Record<'bike' | 'auto', boolean> = { bike: false, auto: false };
  for (const p of locationStore.listAll()) {
    if (p.cityId !== cityId || !p.online || p.flaggedMocked || p.safetyPaused) continue;
    if (now - p.updatedAt > ttlMs) continue;
    if (p.kycStatus !== 'approved' || p.gender !== 'female') continue;
    if (p.vehicleType === 'bike' || p.vehicleType === 'auto') out[p.vehicleType] = true;
  }
  return out;
}

/* ───────────────────────── pilot preferences ───────────────────────── */

export async function updatePilotPreferences(
  pilotId: string,
  body: { shakthiOnlyMode?: boolean; shakthiAllowDaytimeParcels?: boolean },
) {
  const pilot = await Pilot.findById(pilotId).select('gender kycStatus').lean();
  if (!pilot) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  if (pilot.kycStatus !== 'approved' || pilot.gender !== 'female') {
    throw new AppError('FORBIDDEN', 'Shakthi settings are only for verified women pilots', 403);
  }
  const set: Record<string, boolean> = {};
  if (body.shakthiOnlyMode !== undefined) set.shakthiOnlyMode = body.shakthiOnlyMode;
  if (body.shakthiAllowDaytimeParcels !== undefined) set.shakthiAllowDaytimeParcels = body.shakthiAllowDaytimeParcels;
  const updated = await Pilot.findByIdAndUpdate(pilotId, { $set: set }, { returnDocument: 'after' })
    .select('shakthiOnlyMode shakthiAllowDaytimeParcels')
    .lean();
  // The live (in-memory) copy is what dispatch reads: apply right away, not at the next GPS ping.
  const live = locationStore.get(pilotId);
  if (live) locationStore.setStatus(pilotId, live.status, set);
  return {
    shakthiOnlyMode: updated?.shakthiOnlyMode === true,
    shakthiAllowDaytimeParcels: updated?.shakthiAllowDaytimeParcels === true,
  };
}

/* ───────────────────────── mismatch handling ───────────────────────── */

/** Rider says the pilot does not match the photo / gender: pilot goes offline until ops review, ops get a high alert. */
export async function pauseAfterIdentityMismatch(
  app: FastifyInstance,
  input: { rideId: string; pilotId: string; riderId: string },
) {
  await Pilot.updateOne(
    { _id: input.pilotId },
    { $set: { safetyPaused: true, safetyPausedAt: new Date(), online: false, idle: true } },
  );
  markPilotOffline(input.pilotId);
  try {
    app.io?.of('/pilot').to(`pilot:${input.pilotId}`).emit('pilot:safety_paused', { rideId: input.rideId });
  } catch {
    /* socket optional */
  }
  await SafetyAlert.create({
    type: 'SHAKTHI_PILOT_MISMATCH',
    severity: 'high',
    rideId: new Types.ObjectId(input.rideId),
    pilotId: new Types.ObjectId(input.pilotId),
    riderId: new Types.ObjectId(input.riderId),
  });
}

/** A pilot reported a man on a Shakthi booking: count a strike; the 2nd flags the account for ops. */
export async function recordMaleRiderStrike(input: { rideId: string; pilotId: string; riderId: string }) {
  const rider = await Rider.findByIdAndUpdate(
    input.riderId,
    { $inc: { shakthiMismatchStrikes: 1 } },
    { returnDocument: 'after' },
  )
    .select('shakthiMismatchStrikes shakthiFlagged')
    .lean();
  if (!rider) return;
  if ((rider.shakthiMismatchStrikes ?? 0) >= SHAKTHI_MISMATCH_STRIKE_LIMIT && rider.shakthiFlagged !== true) {
    // Conditional flip: two simultaneous reports create only one alert.
    const flipped = await Rider.findOneAndUpdate(
      { _id: input.riderId, shakthiFlagged: { $ne: true } },
      { $set: { shakthiFlagged: true } },
    );
    if (flipped) {
      await SafetyAlert.create({
        type: 'SHAKTHI_RIDER_FLAGGED',
        severity: 'medium',
        rideId: new Types.ObjectId(input.rideId),
        pilotId: new Types.ObjectId(input.pilotId),
        riderId: new Types.ObjectId(input.riderId),
        note: `${rider.shakthiMismatchStrikes} Shakthi mismatch strikes`,
      });
    }
  }
}

/* ───────────────────────── admin resolution ───────────────────────── */

async function audit(actor: string, action: string, meta: Record<string, unknown>, before?: unknown, after?: unknown) {
  await AdminAuditLog.create({ actor, action, key: 'shakthi', before, after, meta });
}

async function resolveAlerts(filter: Record<string, unknown>, actor: string, resolution: string) {
  await SafetyAlert.updateMany(
    { ...filter, status: 'open' },
    { $set: { status: 'resolved', resolvedBy: actor, resolvedAt: new Date(), resolution } },
  );
}

function assertId(id: string, what: string) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', `${what} not found`, 404);
}

export async function unpausePilot(actor: string, pilotId: string) {
  assertId(pilotId, 'Pilot');
  const before = await Pilot.findByIdAndUpdate(
    pilotId,
    { $set: { safetyPaused: false }, $unset: { safetyPausedAt: 1 } },
    { returnDocument: 'before' },
  )
    .select('safetyPaused')
    .lean();
  if (!before) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  await resolveAlerts({ type: 'SHAKTHI_PILOT_MISMATCH', pilotId }, actor, 'pilot_unpaused');
  await audit(actor, 'shakthi.pilot_unpause', { pilotId }, { safetyPaused: before.safetyPaused }, { safetyPaused: false });
  return { id: pilotId, safetyPaused: false };
}

export async function suspendPilotFromAlert(actor: string, pilotId: string, reason: string, app?: { io?: unknown }) {
  assertId(pilotId, 'Pilot');
  const { suspendPilot } = await import('../ledger/service.js');
  if (!(await Pilot.exists({ _id: pilotId }))) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  const data = await suspendPilot(actor, pilotId, reason, app);
  await resolveAlerts({ type: 'SHAKTHI_PILOT_MISMATCH', pilotId }, actor, 'pilot_suspended');
  await audit(actor, 'shakthi.pilot_suspend', { pilotId, reason });
  return data;
}

export async function clearRiderFlag(actor: string, riderId: string) {
  assertId(riderId, 'Rider');
  const before = await Rider.findByIdAndUpdate(
    riderId,
    { $set: { shakthiFlagged: false, shakthiMismatchStrikes: 0 } },
    { returnDocument: 'before' },
  )
    .select('shakthiFlagged shakthiMismatchStrikes')
    .lean();
  if (!before) throw new AppError('NOT_FOUND', 'Rider not found', 404);
  await resolveAlerts({ type: 'SHAKTHI_RIDER_FLAGGED', riderId }, actor, 'flag_cleared');
  await audit(actor, 'shakthi.rider_clear_flag', { riderId }, before, { shakthiFlagged: false, shakthiMismatchStrikes: 0 });
  return { id: riderId, shakthiFlagged: false, shakthiBlocked: false };
}

export async function blockRiderShakthi(actor: string, riderId: string) {
  assertId(riderId, 'Rider');
  const before = await Rider.findByIdAndUpdate(riderId, { $set: { shakthiBlocked: true } }, { returnDocument: 'before' })
    .select('shakthiBlocked')
    .lean();
  if (!before) throw new AppError('NOT_FOUND', 'Rider not found', 404);
  await resolveAlerts({ type: 'SHAKTHI_RIDER_FLAGGED', riderId }, actor, 'shakthi_blocked');
  await audit(actor, 'shakthi.rider_block', { riderId }, { shakthiBlocked: before.shakthiBlocked }, { shakthiBlocked: true });
  return { id: riderId, shakthiBlocked: true };
}

/** Open (default) or resolved alerts with the people involved, newest first. */
export async function listSafetyAlerts(status: 'open' | 'resolved', page: number, limit: number) {
  const filter = { status };
  const [rows, total] = await Promise.all([
    SafetyAlert.find(filter)
      .sort({ severity: 1, createdAt: -1 }) // 'high' sorts before 'medium'
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    SafetyAlert.countDocuments(filter),
  ]);
  const [pilots, riders] = await Promise.all([
    Pilot.find({ _id: { $in: rows.map((r) => r.pilotId).filter(Boolean) } })
      .select('name phone vehicleNumber photoKey safetyPaused status')
      .lean(),
    Rider.find({ _id: { $in: rows.map((r) => r.riderId).filter(Boolean) } })
      .select('name phone shakthiMismatchStrikes shakthiFlagged shakthiBlocked')
      .lean(),
  ]);
  const pilotById = new Map(pilots.map((p) => [String(p._id), p]));
  const riderById = new Map(riders.map((r) => [String(r._id), r]));
  const { signedGetUrl } = await import('../uploads/service.js');
  const items = await Promise.all(
    rows.map(async (a) => {
      const p = a.pilotId ? pilotById.get(String(a.pilotId)) : undefined;
      const r = a.riderId ? riderById.get(String(a.riderId)) : undefined;
      let selfieUrl: string | null = null;
      if (p?.photoKey) selfieUrl = await signedGetUrl(p.photoKey).catch(() => null);
      return {
        id: String(a._id),
        type: a.type,
        severity: a.severity,
        status: a.status,
        rideId: a.rideId ? String(a.rideId) : null,
        note: a.note ?? null,
        createdAt: a.createdAt,
        resolution: a.resolution ?? null,
        pilot: p
          ? {
              id: String(p._id),
              name: p.name ?? null,
              phone: p.phone,
              vehicleNumber: p.vehicleNumber ?? null,
              selfieUrl,
              safetyPaused: p.safetyPaused === true,
              status: p.status,
            }
          : null,
        rider: r
          ? {
              id: String(r._id),
              name: r.name ?? null,
              phone: r.phone,
              strikes: r.shakthiMismatchStrikes ?? 0,
              flagged: r.shakthiFlagged === true,
              blocked: r.shakthiBlocked === true,
            }
          : null,
      };
    }),
  );
  return { items, page, limit, total };
}
