import type { FastifyInstance } from 'fastify';
import { Types } from 'mongoose';
import { AppError } from '../../lib/errors.js';
import { AdminAuditLog } from '../app/model.js';
import { Pilot, Rider } from '../auth/model.js';
import { Ride } from '../rides/model.js';
import { emitToAdmins } from '../socket/admin.js';
import { sendPush } from '../push/service.js';
import { notifyEvent } from '../push/notificationService.js';
import { sendSosSms } from '../auth/sms.js';
import { SupportConfig } from '../support/model.js';
import { normalizeIndianNumber } from '../support/schemas.js';
import { ACTIVE_PILOT_STATUSES, ACTIVE_RIDER_STATUSES } from '../rides/stateMachine.js';
import { SOS_HISTORY_CAP, SosAlert, type SosStatus } from './model.js';

export type SosPoint = { lat: number; lng: number; accuracyMeters: number | null; capturedAt: Date };
type Role = 'CUSTOMER' | 'PILOT';
export type EmergencyContact = { name: string | null; phone: string };
type Caller = { sub: string; typ: 'access' | 'pilot' };

/** Legacy rows hold 'open' | 'ack' | 'closed'. */
const LEGACY: Record<string, SosStatus> = { open: 'OPEN', ack: 'ACKNOWLEDGED', closed: 'RESOLVED' };
export const normalizeStatus = (s: unknown): SosStatus =>
  (['OPEN', 'ACKNOWLEDGED', 'RESOLVED'] as const).find((x) => x === s) ?? LEGACY[String(s)] ?? 'OPEN';

/** Every stored spelling of a status (current + legacy) for queries. */
const STORED: Record<SosStatus, string[]> = {
  OPEN: ['OPEN', 'open'],
  ACKNOWLEDGED: ['ACKNOWLEDGED', 'ack'],
  RESOLVED: ['RESOLVED', 'closed'],
};
export const storedStatuses = (s: SosStatus) => STORED[s];

export const mapsUrlFor = (lat: number, lng: number) => `https://www.google.com/maps?q=${lat},${lng}`;

type Doc = {
  _id: Types.ObjectId;
  rideId?: Types.ObjectId | null;
  riderId?: Types.ObjectId | null;
  userId?: Types.ObjectId | null;
  userRole?: Role | null;
  userPhone?: string | null;
  userName?: string | null;
  pilotId?: Types.ObjectId | null;
  pilotName?: string | null;
  pilotPhone?: string | null;
  vehicleNumber?: string | null;
  status?: string;
  initialLocation?: SosPoint | null;
  latestLocation?: SosPoint | null;
  locationHistory?: SosPoint[];
  mapsUrl?: string | null;
  emergencyContact?: { name?: string | null; phone?: string | null } | null;
  lat?: number | null;
  lng?: number | null;
  note?: string | null;
  notes?: string | null;
  resolvedBy?: string | null;
  resolvedAt?: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
};

const point = (p?: SosPoint | null) =>
  p ? { lat: p.lat, lng: p.lng, accuracyMeters: p.accuracyMeters ?? null, capturedAt: p.capturedAt } : null;
const idOrNull = (v?: Types.ObjectId | null) => (v ? String(v) : null);

/** Wire shape shared by the rider/pilot responses, the admin list and the socket event. Legacy rows are normalised. */
export function serializeSos(d: Doc, opts: { history?: boolean } = { history: true }) {
  const legacyPoint =
    d.lat != null && d.lng != null ? { lat: d.lat, lng: d.lng, accuracyMeters: null, capturedAt: d.createdAt ?? new Date(0) } : null;
  const initial = point(d.initialLocation) ?? legacyPoint;
  const latest = point(d.latestLocation) ?? initial;
  return {
    id: String(d._id),
    rideId: idOrNull(d.rideId),
    userId: idOrNull(d.userId ?? d.riderId),
    userRole: d.userRole ?? 'CUSTOMER',
    userPhone: d.userPhone ?? null,
    userName: d.userName ?? null,
    pilotId: idOrNull(d.pilotId),
    pilotName: d.pilotName ?? null,
    pilotPhone: d.pilotPhone ?? null,
    vehicleNumber: d.vehicleNumber ?? null,
    status: normalizeStatus(d.status),
    initialLocation: initial,
    latestLocation: latest,
    locationHistory: opts.history === false ? [] : (d.locationHistory ?? []).map((p) => point(p)),
    mapsUrl: d.mapsUrl ?? (latest ? mapsUrlFor(latest.lat, latest.lng) : null),
    emergencyContact: d.emergencyContact?.phone
      ? { name: d.emergencyContact.name ?? null, phone: d.emergencyContact.phone }
      : null,
    notes: d.notes ?? null,
    resolvedBy: d.resolvedBy ?? null,
    resolvedAt: d.resolvedAt ?? null,
    createdAt: d.createdAt ?? null,
    updatedAt: d.updatedAt ?? null,
    // Legacy fields kept for the older admin page / consumers.
    riderId: idOrNull(d.riderId),
    lat: d.lat ?? initial?.lat ?? null,
    lng: d.lng ?? initial?.lng ?? null,
    note: d.note ?? null,
  };
}

/** Statuses where the rider may see / call the assigned pilot: from assignment until pickup (same rule as the ride API). */
const PILOT_PHONE_VISIBLE = ['pilot_assigned', 'pilot_arriving', 'pilot_arrived'];

/**
 * The copy of an alert that goes back to the rider / pilot who triggered it. The pilot's phone reaches the RIDER only
 * while that ride is actively in its pickup phase; for a past / completed / cancelled ride it is stripped, so an old
 * SOS can never be used to keep a pilot's number. (A pilot's own number in their own alert is theirs to see.)
 * Admin records and the admin socket feed are NOT passed through here and keep `pilotPhone`.
 */
export function userFacing<T extends { pilotPhone: string | null }>(alert: T, role: Role, rideStatus?: string | null): T {
  if (role === 'PILOT') return alert;
  return rideStatus && PILOT_PHONE_VISIBLE.includes(rideStatus) ? alert : { ...alert, pilotPhone: null };
}

async function rideStatusOf(rideId?: Types.ObjectId | string | null) {
  if (!rideId) return null;
  return (await Ride.findById(rideId).select('status').lean())?.status ?? null;
}

/**
 * Best-effort clean-up of a client-sent emergency contact. An SOS must never fail because of a bad contact,
 * so anything malformed is dropped (null) instead of rejected.
 */
export function cleanEmergencyContact(raw: unknown): EmergencyContact | null {
  if (!raw || typeof raw !== 'object') return null;
  const { name, phone } = raw as { name?: unknown; phone?: unknown };
  const normalized = typeof phone === 'string' ? normalizeIndianNumber(phone.trim()) : null;
  if (!normalized) return null;
  const cleanName = typeof name === 'string' ? name.trim().slice(0, 80) : '';
  return { name: cleanName || null, phone: normalized };
}

async function identityFor(caller: Caller, rideId?: string) {
  const role: Role = caller.typ === 'pilot' ? 'PILOT' : 'CUSTOMER';
  let ride = null as { _id: Types.ObjectId; riderId: Types.ObjectId; pilotId?: Types.ObjectId | null; status?: string } | null;
  if (rideId) {
    // An SOS may only point at the caller's own ride (it also pings the ops team).
    const owner = role === 'PILOT' ? { pilotId: caller.sub } : { riderId: caller.sub };
    ride = (await Ride.findOne({ _id: rideId, ...owner })
      .select('riderId pilotId status')
      .lean()) as unknown as typeof ride;
    if (!ride) throw new AppError('NOT_FOUND', 'Ride not found', 404);
  }
  if (!ride) {
    // No ride passed: attach the caller's current trip so ops know who is with them.
    const active = role === 'PILOT'
      ? { pilotId: caller.sub, status: { $in: ACTIVE_PILOT_STATUSES } }
      : { riderId: caller.sub, status: { $in: ACTIVE_RIDER_STATUSES } };
    ride = (await Ride.findOne(active).sort({ createdAt: -1 }).select('riderId pilotId status').lean()) as unknown as typeof ride;
  }
  const user =
    role === 'PILOT'
      ? await Pilot.findById(caller.sub).select('name phone vehicleNumber').lean()
      : await Rider.findById(caller.sub).select('name phone').lean();
  const pilot =
    role === 'PILOT'
      ? (user as { name?: string; phone?: string; vehicleNumber?: string } | null)
      : ride?.pilotId
        ? await Pilot.findById(ride.pilotId).select('name phone vehicleNumber').lean()
        : null;
  const pilotId = role === 'PILOT' ? caller.sub : ride?.pilotId ? String(ride.pilotId) : undefined;
  return {
    role,
    ride,
    fields: {
      userId: caller.sub,
      userRole: role,
      userPhone: user?.phone,
      userName: user?.name,
      ...(role === 'CUSTOMER' ? { riderId: caller.sub } : ride?.riderId ? { riderId: String(ride.riderId) } : {}),
      ...(ride ? { rideId: String(ride._id) } : {}),
      ...(pilotId ? { pilotId } : {}),
      pilotName: pilot?.name,
      pilotPhone: pilot?.phone,
      vehicleNumber: pilot?.vehicleNumber,
    },
  };
}

/** Tells the ops team about a NEW alert, on every channel. Best effort: never awaited, never fails the SOS. */
function notifyOps(app: FastifyInstance, doc: { _id: Types.ObjectId }, role: Role, userPhone?: string | null, rideId?: string) {
  // The SMS is the channel that reaches somebody when no admin panel is open.
  void SupportConfig.findById('default')
    .select('sosNotifyPhone')
    .lean()
    .then((cfg) => sendSosSms(cfg?.sosNotifyPhone ?? '', { role: role === 'PILOT' ? 'Pilot' : 'Customer', phone: userPhone ?? null }, app.log))
    .catch((err: Error) => app.log.error({ event: 'sos_sms_failed', reason: err.name }, 'SOS raised but the SMS to ops could not be sent'));
  void sendPush({
    topic: 'ops_sos',
    title: 'SOS alert',
    body: `${role === 'PILOT' ? 'Pilot' : 'Rider'} SOS${rideId ? ` ride ${rideId}` : ''}`,
    data: { sosId: String(doc._id), rideId: rideId ?? '' },
  });
}

const RECENT_MS = 10 * 60_000;

/**
 * The caller's own unresolved alert for the same ride (or for no ride) raised in the last RECENT_MS, if any.
 * Shared by `/sos/trigger` and the legacy `POST /sos` so a double tap / retry never fans out N alerts and N ops pushes.
 */
async function findRecentOpenAlert(userId: string, rideId?: string) {
  return SosAlert.findOne({
    userId,
    status: { $in: [...STORED.OPEN, ...STORED.ACKNOWLEDGED] },
    createdAt: { $gte: new Date(Date.now() - RECENT_MS) },
    rideId: rideId ? new Types.ObjectId(rideId) : { $exists: false },
  })
    .select('_id status')
    .lean();
}

/**
 * Creates an OPEN alert and pushes it to admin clients. A repeat trigger (double tap / retry) for the same ride by
 * the same user while an alert is still unresolved reuses it and just records the new location.
 */
export async function triggerSos(
  app: FastifyInstance,
  caller: Caller,
  input: { rideId?: string; lat: number; lng: number; accuracyMeters?: number; emergencyContact?: unknown },
) {
  const { role, fields, ride } = await identityFor(caller, input.rideId);
  const rideId = fields.rideId;
  const contact = cleanEmergencyContact(input.emergencyContact);
  const loc: SosPoint = { lat: input.lat, lng: input.lng, accuracyMeters: input.accuracyMeters ?? null, capturedAt: new Date() };

  const existing = await findRecentOpenAlert(caller.sub, rideId);
  if (existing) {
    // Fill the contact on the reused alert only if it had none.
    if (contact) await SosAlert.updateOne({ _id: existing._id, 'emergencyContact.phone': { $exists: false } }, { $set: { emergencyContact: contact } });
    const doc = await recordPing(app, String(existing._id), caller.sub, input); // already user-facing (pilot phone rule applied)
    return { created: false as const, alert: doc };
  }

  const doc = await SosAlert.create({
    ...fields,
    ...(contact ? { emergencyContact: contact } : {}),
    status: 'OPEN',
    initialLocation: loc,
    latestLocation: loc,
    locationHistory: [loc],
    mapsUrl: mapsUrlFor(loc.lat, loc.lng),
  } as never);
  const alert = serializeSos(doc.toObject() as unknown as Doc);
  emitToAdmins(app, 'admin:sos_alert', alert); // admins get the full record, pilot phone included
  notifyOps(app, doc, role, fields.userPhone, rideId);
  if (role === 'CUSTOMER') void notifyEvent('SOS_CONFIRMED', caller.sub, { rideId });
  return { created: true as const, alert: userFacing(alert, role, ride?.status) };
}

/** Appends a location ping (owner only, alert not resolved). History keeps the last SOS_HISTORY_CAP pings. */
export async function recordPing(
  app: FastifyInstance,
  id: string,
  userId: string,
  input: { lat: number; lng: number; accuracyMeters?: number },
) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'SOS not found', 404);
  const loc: SosPoint = { lat: input.lat, lng: input.lng, accuracyMeters: input.accuracyMeters ?? null, capturedAt: new Date() };
  const mapsUrl = mapsUrlFor(loc.lat, loc.lng);
  const doc = await SosAlert.findOneAndUpdate(
    { _id: id, userId, status: { $nin: STORED.RESOLVED } },
    {
      $set: { latestLocation: loc, mapsUrl },
      $push: { locationHistory: { $each: [loc], $slice: -SOS_HISTORY_CAP } },
    },
    { returnDocument: 'after' },
  ).lean();
  if (!doc) {
    // Not the caller's alert (or no such alert) is a 404; their own resolved alert is a 409.
    if (await SosAlert.exists({ _id: id, userId })) {
      throw new AppError('SOS_RESOLVED', 'This SOS has already been resolved', 409);
    }
    throw new AppError('NOT_FOUND', 'SOS not found', 404);
  }
  const alert = serializeSos(doc as unknown as Doc);
  emitToAdmins(app, 'admin:sos_location_update', {
    id: alert.id,
    latestLocation: alert.latestLocation,
    mapsUrl: alert.mapsUrl,
    status: alert.status,
  });
  return userFacing(alert, (alert.userRole as Role) ?? 'CUSTOMER', await rideStatusOf(doc.rideId));
}

export async function listSos(q: { status?: SosStatus; page: number; limit: number }) {
  const filter = q.status ? { status: { $in: STORED[q.status] } } : {};
  const [items, total] = await Promise.all([
    SosAlert.find(filter as never)
      .sort({ createdAt: -1 })
      .skip((q.page - 1) * q.limit)
      .limit(q.limit)
      .lean(),
    SosAlert.countDocuments(filter as never),
  ]);
  // The ping trail can be 100 entries per alert; the list leaves it out (GET /admin/sos/:id has it).
  return { items: items.map((d) => serializeSos(d as unknown as Doc, { history: false })), page: q.page, limit: q.limit, total };
}

export async function getSos(id: string) {
  const doc = Types.ObjectId.isValid(id) ? await SosAlert.findById(id).lean() : null;
  if (!doc) throw new AppError('NOT_FOUND', 'SOS not found', 404);
  return serializeSos(doc as unknown as Doc);
}

/** OPEN -> ACKNOWLEDGED, OPEN | ACKNOWLEDGED -> RESOLVED. Atomic on the expected current status. */
export async function reviewSos(
  app: FastifyInstance,
  actor: string,
  id: string,
  body: { status: 'ACKNOWLEDGED' | 'RESOLVED'; note?: string },
) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'SOS not found', 404);
  const from: SosStatus[] = body.status === 'ACKNOWLEDGED' ? ['OPEN'] : ['OPEN', 'ACKNOWLEDGED'];
  const now = new Date();
  const set: Record<string, unknown> =
    body.status === 'ACKNOWLEDGED'
      ? { status: 'ACKNOWLEDGED', ackBy: actor, ackAt: now }
      : { status: 'RESOLVED', resolvedBy: actor, resolvedAt: now };
  if (body.note) set.notes = body.note;
  const before = await SosAlert.findById(id).select('status').lean();
  const doc = await SosAlert.findOneAndUpdate(
    { _id: id, status: { $in: from.flatMap((s) => STORED[s]) } },
    { $set: set },
    { returnDocument: 'after' },
  ).lean();
  if (!doc) {
    if (!before) throw new AppError('NOT_FOUND', 'SOS not found', 404);
    throw new AppError(
      'SOS_INVALID_TRANSITION',
      `Cannot move an SOS from ${normalizeStatus(before.status)} to ${body.status}`,
      409,
    );
  }
  await AdminAuditLog.create({
    actor,
    action: body.status === 'RESOLVED' ? 'sos.resolve' : 'sos.acknowledge',
    key: 'sos',
    before: { status: normalizeStatus(before?.status) },
    after: { status: body.status },
    meta: { sosId: id },
  });
  const alert = serializeSos(doc as unknown as Doc);
  emitToAdmins(app, 'admin:sos_location_update', {
    id: alert.id,
    latestLocation: alert.latestLocation,
    mapsUrl: alert.mapsUrl,
    status: alert.status,
  });
  return alert;
}

/**
 * Legacy `POST /sos` (rider app builds before the live pipeline): same alert record, optional location.
 * Same open-alert dedupe as `triggerSos`: a repeat call by the same rider for the same ride (or no ride) within
 * RECENT_MS reuses the unresolved alert (location recorded as a ping, contact filled only if it had none) and does
 * NOT re-send the ops push / admin `admin:sos_alert` / rider notification.
 */
export async function legacyRiderSos(
  app: FastifyInstance,
  riderId: string,
  body: { rideId?: string; lat?: number; lng?: number; note?: string; emergencyContact?: unknown },
) {
  const { fields } = await identityFor({ sub: riderId, typ: 'access' }, body.rideId);
  const contact = cleanEmergencyContact(body.emergencyContact);
  const valid =
    body.lat != null && body.lng != null && Math.abs(body.lat) <= 90 && Math.abs(body.lng) <= 180;
  const loc: SosPoint | null = valid
    ? { lat: body.lat!, lng: body.lng!, accuracyMeters: null, capturedAt: new Date() }
    : null;

  const existing = await findRecentOpenAlert(riderId, fields.rideId);
  if (existing) {
    if (contact) {
      await SosAlert.updateOne(
        { _id: existing._id, 'emergencyContact.phone': { $exists: false } },
        { $set: { emergencyContact: contact } },
      );
    }
    if (!loc) return { _id: existing._id, status: existing.status };
    // recordPing only throws when the alert was resolved between the lookup and the ping: then raise a fresh one below.
    const alert = await recordPing(app, String(existing._id), riderId, { lat: loc.lat, lng: loc.lng }).catch(() => null);
    if (alert) return { _id: existing._id, status: alert.status };
  }

  const doc = await SosAlert.create({
    ...fields,
    ...(contact ? { emergencyContact: contact } : {}),
    status: 'OPEN',
    lat: body.lat,
    lng: body.lng,
    note: body.note,
    ...(loc
      ? { initialLocation: loc, latestLocation: loc, locationHistory: [loc], mapsUrl: mapsUrlFor(loc.lat, loc.lng) }
      : {}),
  } as never);
  emitToAdmins(app, 'admin:sos_alert', serializeSos(doc.toObject() as unknown as Doc));
  notifyOps(app, doc, 'CUSTOMER', fields.userPhone, body.rideId);
  void notifyEvent('SOS_CONFIRMED', riderId, { rideId: body.rideId });
  return doc;
}
