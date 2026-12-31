import { Types } from 'mongoose';
import { readCityPricing } from '../rides/pricing.js';
import { priceTrip } from '../rides/fare.js';
import { ensureDefaultFareRules, WAITING_DEFAULTS } from '../rides/fareDefaults.js';
import { AppError } from '../../lib/errors.js';
import { configCache } from '../../lib/cache.js';
import { HEAVY_QUERY_MAX_MS } from '../../lib/db.js';
import {
  AdminAuditLog,
  City,
  CommissionRule,
  FareRule,
  ServiceType,
  Zone,
} from '../app/model.js';
import { Pilot, Rider } from '../auth/model.js';
import { Ride } from '../rides/model.js';
import { getLiveOnlinePilotIds } from '../dispatch/liveOnline.js';
import { istDayBounds } from './ist.js';
import { checkPolygon } from '../zones/geo.js';
import { getZonesConfig, invalidateZoneCaches, zonesConfigured } from '../zones/service.js';
import type {
  cityUpsertSchema,
  commissionUpsertSchema,
  farePreviewSchema,
  fareUpsertSchema,
  servicePatchSchema,
  zoneUpsertSchema,
} from './schemas.js';
import type { z } from 'zod';

export async function getOverview(fromYmd: string, toYmd: string) {
  let bounds: { from: Date; to: Date };
  try {
    bounds = istDayBounds(fromYmd, toYmd);
  } catch {
    throw new AppError('VALIDATION_ERROR', 'Invalid from/to dates', 400);
  }
  const { from, to } = bounds;
  const created = { createdAt: { $gte: from, $lte: to } };

  const [
    riderSignups,
    pilotSignups,
    ridesRequested,
    ridesCompleted,
    ridesCancelled,
    gmvAgg,
    revenueAgg,
    onlinePilots,
    avgEtaAgg,
  ] = await Promise.all([
    Rider.countDocuments(created).maxTimeMS(HEAVY_QUERY_MAX_MS),
    Pilot.countDocuments(created).maxTimeMS(HEAVY_QUERY_MAX_MS),
    Ride.countDocuments(created).maxTimeMS(HEAVY_QUERY_MAX_MS),
    Ride.countDocuments({ ...created, status: { $in: ['completed', 'paid'] } }).maxTimeMS(HEAVY_QUERY_MAX_MS),
    Ride.countDocuments({
      ...created,
      status: {
        $in: ['cancelled_by_rider', 'cancelled_by_pilot', 'cancelled_by_system', 'no_pilot_found'],
      },
    }).maxTimeMS(HEAVY_QUERY_MAX_MS),
    Ride.aggregate<{ total: number }>([
      { $match: { ...created, status: { $in: ['completed', 'paid'] } } },
      { $group: { _id: null, total: { $sum: '$fareTotalPaise' } } },
    ]).option({ maxTimeMS: HEAVY_QUERY_MAX_MS }),
    Ride.aggregate<{ total: number }>([
      // Trips, plus late-cancel fees that were really collected (they stay on the cancelled ride).
      { $match: { ...created, $or: [{ status: { $in: ['completed', 'paid'] } }, { cancelFeeStatus: 'collected' }] } },
      { $group: { _id: null, total: { $sum: '$platformRevenuePaise' } } },
    ]).option({ maxTimeMS: HEAVY_QUERY_MAX_MS }),
    getLiveOnlinePilotIds().then((ids) => ids.size),
    Ride.aggregate<{ avg: number }>([
      {
        $match: {
          ...created,
          pickupEtaSec: { $ne: null },
          status: { $in: ['completed', 'paid', 'in_progress', 'pilot_arriving', 'pilot_arrived'] },
        },
      },
      { $group: { _id: null, avg: { $avg: '$pickupEtaSec' } } },
    ]).option({ maxTimeMS: HEAVY_QUERY_MAX_MS }),
  ]);

  return {
    from: fromYmd,
    to: toYmd,
    fromUtc: from.toISOString(),
    toUtc: to.toISOString(),
    signups: { riders: riderSignups, pilots: pilotSignups },
    logins: { riders: 0, pilots: 0 }, // dedicated login events in later analytics phase
    rides: {
      requested: ridesRequested,
      completed: ridesCompleted,
      cancelled: ridesCancelled,
    },
    gmvPaise: gmvAgg[0]?.total ?? 0,
    platformRevenuePaise: revenueAgg[0]?.total ?? 0,
    onlinePilotsNow: onlinePilots,
    averagePickupEtaSec: avgEtaAgg[0]?.avg ?? null,
    screenTimeSec: 0,
    ...(await (async () => {
      try {
        const { overviewAnalytics } = await import('../analytics/service.js');
        const a = await overviewAnalytics(fromYmd, toYmd);
        return {
          logins: { riders: a.logins, pilots: 0 },
          screenTimeSec: a.screenTimeSec,
          dau: { riders: a.dauCustomer, pilots: a.dauPilot },
        };
      } catch {
        return {};
      }
    })()),
  };
}

export async function listAudit(page: number, limit: number) {
  const filter = {};
  const [items, total] = await Promise.all([
    AdminAuditLog.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .maxTimeMS(HEAVY_QUERY_MAX_MS)
      .lean(),
    AdminAuditLog.countDocuments(filter).maxTimeMS(HEAVY_QUERY_MAX_MS),
  ]);
  return {
    items: items.map((a) => ({
      id: String(a._id),
      actor: a.actor,
      action: a.action,
      key: a.key,
      before: a.before,
      after: a.after,
      meta: a.meta,
      at: a.createdAt,
    })),
    page,
    limit,
    total,
  };
}

export async function listCities() {
  const cities = await City.find().sort({ name: 1 }).lean();
  const zoneCounts = await Zone.aggregate<{ _id: unknown; n: number }>([
    { $match: { enabled: true, type: { $ne: 'blocked' } } },
    { $group: { _id: '$cityId', n: { $sum: 1 } } },
  ]);
  const activeZones = new Map(zoneCounts.map((z) => [String(z._id), z.n]));
  return cities.map((c) => {
    const coords = c.center?.coordinates ?? [0, 0];
    return {
      id: String(c._id),
      name: c.name,
      slug: c.slug,
      enabled: c.enabled,
      timezone: c.timezone,
      center: { lng: coords[0] ?? 0, lat: coords[1] ?? 0 },
      services: c.services,
      shakthiEnabled: c.shakthiEnabled !== false,
      activeZoneCount: activeZones.get(String(c._id)) ?? 0,
      version: c.version ?? 1,
      pricing: readCityPricing(c.pricing),
    };
  });
}

export async function upsertCity(actor: string, body: z.infer<typeof cityUpsertSchema>, id?: string) {
  const before = id ? await City.findById(id).lean() : null;
  if (id && !before) throw new AppError('NOT_FOUND', 'City not found', 404);
  let center = body.center;
  if (!center) {
    const cur = before?.center?.coordinates;
    if (cur && cur.length === 2) {
      center = { lng: cur[0]!, lat: cur[1]! };
    } else {
      // New city without a pin: the server finds the town ("Nekkonda" -> "Nekkonda, India").
      const { adminGeocode } = await import('../maps/service.js');
      const found = await adminGeocode(actor, `${body.name}, India`);
      if (!found) {
        throw new AppError('VALIDATION_ERROR', `Could not find "${body.name}" on the map. Check the spelling or drop a pin.`, 400);
      }
      center = { lat: found.lat, lng: found.lng };
    }
  }
  const payload = {
    name: body.name,
    slug: body.slug,
    enabled: body.enabled,
    timezone: body.timezone,
    center: { type: 'Point' as const, coordinates: [center.lng, center.lat] },
    services: body.services,
    ...(body.shakthiEnabled !== undefined ? { shakthiEnabled: body.shakthiEnabled } : {}),
    ...(body.pricing ? { pricing: body.pricing } : {}),
  };
  const cityConflict = () => new AppError('VERSION_CONFLICT', 'Someone else changed this city. Reload and try again.', 409);
  if (before && body.expectedVersion !== undefined && (before.version ?? 1) !== body.expectedVersion) throw cityConflict();
  let doc;
  try {
    doc = id
      ? await City.findOneAndUpdate(
          // legacy cities (before versioning) have no version field
          before?.version == null ? { _id: id, version: { $exists: false } } : { _id: id, version: before.version },
          before?.version == null ? { $set: { ...payload, version: 2 } } : { $set: payload, $inc: { version: 1 } },
          { returnDocument: 'after' },
        )
      : await City.create({ ...payload, version: 1 });
  } catch (e: unknown) {
    if (e && typeof e === 'object' && (e as { code?: number }).code === 11000) {
      throw new AppError('CITY_SLUG_TAKEN', 'A city with that short ID already exists. Pick another.', 409);
    }
    throw e;
  }
  if (!doc) throw cityConflict();
  // New city: give it starter fare rules for every service so estimates work before ops tune the rates.
  if (!id) await ensureDefaultFareRules(doc._id);
  configCache.invalidatePrefix('bootstrap:');
  invalidateZoneCaches();
  await AdminAuditLog.create({
    actor,
    action: id ? 'city.update' : 'city.create',
    key: 'city',
    before,
    after: doc.toObject(),
  });
  return { id: String(doc._id), slug: doc.slug, center: { lat: center.lat, lng: center.lng }, version: doc.version };
}

/** What counts as an active service zone: the same rule zonesConfigured() uses to decide whether enforcement is on. */
const ACTIVE_SERVICE_ZONE = { enabled: true, type: { $ne: 'blocked' as const } };

/**
 * Last-zone guard: with no enabled service zone left, enforcement switches itself OFF and booking opens everywhere.
 * Never let one admin action do that by accident. `remaining` selects the zones that stay after the action.
 */
async function assertServiceZoneRemains(
  remaining: { _id: { $ne: string } } | { cityId: { $ne: string } },
  what: string,
): Promise<void> {
  if (await Zone.exists({ ...remaining, ...ACTIVE_SERVICE_ZONE })) return;
  throw new AppError(
    'LAST_SERVICE_ZONE',
    `${what} would turn the service area off and open booking everywhere. Add another service zone first.`,
    409,
  );
}

/**
 * Delete a city and its zones/fare/commission rules, only if it never had rides or pilots (history stays intact)
 * and it does not hold the last active service zones. Otherwise 409 and nothing is deleted: disable it instead.
 */
export async function deleteCity(actor: string, id: string) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'City not found', 404);
  const before = await City.findById(id).lean();
  if (!before) throw new AppError('NOT_FOUND', 'City not found', 404);
  const [rides, pilots] = await Promise.all([Ride.exists({ cityId: id }), Pilot.exists({ cityId: id })]);
  if (rides || pilots) {
    throw new AppError(
      'CITY_HAS_HISTORY',
      'This city has existing rides or pilots and cannot be deleted. Disable it instead.',
      409,
    );
  }
  if (await Zone.exists({ cityId: id, ...ACTIVE_SERVICE_ZONE })) {
    await assertServiceZoneRemains({ cityId: { $ne: id } }, 'This city has the last active service zone. Deleting it');
  }
  const [zones, fares, commissions] = await Promise.all([
    Zone.deleteMany({ cityId: id }),
    FareRule.deleteMany({ cityId: id }),
    CommissionRule.deleteMany({ cityId: id }),
  ]);
  await City.deleteOne({ _id: id });
  configCache.invalidatePrefix('bootstrap:');
  invalidateZoneCaches();
  await AdminAuditLog.create({
    actor,
    action: 'city.delete',
    key: 'city',
    before,
    after: null,
    meta: { zones: zones.deletedCount, fareRules: fares.deletedCount, commissionRules: commissions.deletedCount },
  });
  return { deleted: true, id };
}

/** For one city's service zones: service zones of OTHER cities that overlap them (a pickup there resolves to the wrong city). */
async function crossCityOverlaps(zones: Array<{ _id: unknown; cityId: unknown; enabled: boolean; type?: string | null; polygon?: unknown }>) {
  const out = new Map<string, Array<{ cityId: string; cityName: string; zoneId: string; zoneName: string }>>();
  const mine = zones.filter((z) => z.enabled && (z.type ?? 'service') === 'service' && z.polygon);
  const cityNames = new Map<string, string>();
  for (const z of mine) {
    const query: Record<string, unknown> = {
      cityId: { $ne: z.cityId },
      enabled: true,
      type: { $ne: 'blocked' },
      polygon: { $geoIntersects: { $geometry: z.polygon } },
    };
    const others = await Zone.find(query).select('cityId name').lean();
    if (!others.length) continue;
    const missing = others.map((o) => String(o.cityId)).filter((id) => !cityNames.has(id));
    if (missing.length) {
      for (const c of await City.find({ _id: { $in: missing } }).select('name').lean()) cityNames.set(String(c._id), c.name);
    }
    out.set(
      String(z._id),
      others.map((o) => ({ cityId: String(o.cityId), cityName: cityNames.get(String(o.cityId)) ?? 'another city', zoneId: String(o._id), zoneName: o.name })),
    );
  }
  return out;
}

export async function listZones(cityId?: string) {
  const filter = cityId ? { cityId } : {};
  const zones = await Zone.find(filter).sort({ name: 1 }).lean();
  const overlaps = cityId ? await crossCityOverlaps(zones) : new Map();
  return zones.map((z) => ({
    overlaps: overlaps.get(String(z._id)) ?? [],
    id: String(z._id),
    cityId: String(z.cityId),
    name: z.name,
    enabled: z.enabled,
    type: z.type ?? 'service',
    services: z.services ?? [],
    district: z.district ?? '',
    version: z.version ?? 1,
    areaKm2: z.areaKm2 ?? null,
    coordinates: z.polygon?.coordinates ?? [],
    updatedAt: (z as { updatedAt?: Date }).updatedAt ?? null,
  }));
}

export async function zoneEnforcementStatus() {
  const cfg = await getZonesConfig();
  const configured = await zonesConfigured();
  return { enforce: cfg.enforce, serviceZonesExist: configured, active: cfg.enforce && configured };
}

export async function upsertZone(actor: string, body: z.infer<typeof zoneUpsertSchema>, id?: string) {
  if (!Types.ObjectId.isValid(body.cityId)) throw new AppError('VALIDATION_ERROR', 'Invalid cityId', 400);
  if (id && !Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'Zone not found', 404);
  if (!(await City.exists({ _id: body.cityId }))) throw new AppError('VALIDATION_ERROR', 'Unknown city', 400);
  const shape = checkPolygon(body.coordinates);
  if (!shape.ok) throw new AppError('VALIDATION_ERROR', shape.message, 400);
  const payload = {
    cityId: body.cityId,
    name: body.name,
    enabled: body.enabled,
    type: body.type,
    services: body.services,
    district: body.district,
    areaKm2: shape.areaKm2,
    polygon: { type: 'Polygon' as const, coordinates: [shape.ring] },
  };
  const before = id ? await Zone.findById(id).lean() : null;
  if (id && !before) throw new AppError('NOT_FOUND', 'Zone not found', 404);
  if (before && before.enabled && (before.type ?? 'service') === 'service' && (!payload.enabled || payload.type === 'blocked')) {
    await assertServiceZoneRemains({ _id: { $ne: String(before._id) } }, 'This is the last active service zone. Switching it off');
  }
  if (before && body.expectedVersion !== undefined && (before.version ?? 1) !== body.expectedVersion) {
    throw new AppError('VERSION_CONFLICT', 'Someone else changed this zone. Reload and try again.', 409);
  }
  const doc = id
    ? await Zone.findOneAndUpdate(
        // legacy zones (pre-versioning) have no version field
        before?.version == null ? { _id: id, version: { $exists: false } } : { _id: id, version: before.version },
        before?.version == null ? { $set: { ...payload, version: 2 } } : { $set: payload, $inc: { version: 1 } },
        { returnDocument: 'after' },
      )
    : await Zone.create({ ...payload, version: 1 });
  if (!doc) throw new AppError('VERSION_CONFLICT', 'Someone else changed this zone. Reload and try again.', 409);
  invalidateZoneCaches();
  await AdminAuditLog.create({
    actor,
    action: id ? 'zone.update' : 'zone.create',
    key: 'zone',
    before,
    after: doc.toObject(),
  });
  return { id: String(doc._id), version: doc.version, areaKm2: doc.areaKm2 };
}

/** Delete a zone for good (the audit log keeps its full shape). Same safety net as disabling the last service zone. */
export async function deleteZone(actor: string, id: string, expectedVersion?: number) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'Zone not found', 404);
  const before = await Zone.findById(id).lean();
  if (!before) throw new AppError('NOT_FOUND', 'Zone not found', 404);
  if (expectedVersion !== undefined && (before.version ?? 1) !== expectedVersion) {
    throw new AppError('VERSION_CONFLICT', 'Someone else changed this zone. Reload and try again.', 409);
  }
  if (before.enabled && (before.type ?? 'service') === 'service') {
    await assertServiceZoneRemains({ _id: { $ne: id } }, 'This is the last active service zone. Deleting it');
  }
  // version-checked delete: loses cleanly if someone edited it between our read and now
  const res = await Zone.deleteOne({ _id: id, ...(before.version == null ? { version: { $exists: false } } : { version: before.version }) });
  if (!res.deletedCount) throw new AppError('VERSION_CONFLICT', 'Someone else changed this zone. Reload and try again.', 409);
  invalidateZoneCaches();
  await AdminAuditLog.create({ actor, action: 'zone.delete', key: 'zone', before, after: null });
  return { id };
}

export async function listServices() {
  const services = await ServiceType.find().sort({ order: 1 }).lean();
  return services.map((s) => ({
    id: String(s._id),
    type: s.type,
    name: s.name,
    iconUrl: s.iconUrl,
    order: s.order,
    enabled: s.enabled,
    capacity: s.capacity,
    maxWeightKg: s.maxWeightKg,
    minWeightKg: s.minWeightKg,
  }));
}

export async function patchService(
  actor: string,
  type: string,
  body: z.infer<typeof servicePatchSchema>,
) {
  const serviceType = type as 'bike' | 'auto' | 'parcel' | 'logistics';
  if (!['bike', 'auto', 'parcel', 'logistics'].includes(serviceType)) {
    throw new AppError('VALIDATION_ERROR', 'Invalid service type', 400);
  }
  const before = await ServiceType.findOne({ type: serviceType }).lean();
  if (!before) throw new AppError('NOT_FOUND', 'Service not found', 404);
  const doc = await ServiceType.findOneAndUpdate({ type: serviceType }, body, {
    returnDocument: 'after',
  });
  configCache.invalidatePrefix('bootstrap:');
  await AdminAuditLog.create({
    actor,
    action: 'service.patch',
    key: `service:${serviceType}`,
    before,
    after: doc?.toObject(),
  });
  return doc;
}

export async function listFareRules(cityId?: string) {
  const filter = cityId ? { cityId } : {};
  const rules = await FareRule.find(filter).lean();
  return rules.map((r) => ({
    id: String(r._id),
    cityId: String(r.cityId),
    serviceType: r.serviceType,
    version: r.version,
    baseFarePaise: r.baseFarePaise,
    perKmPaise: r.perKmPaise,
    perMinutePaise: r.perMinutePaise,
    minimumFarePaise: r.minimumFarePaise,
    nightMultiplier: r.nightMultiplier,
    surgeMultiplier: r.surgeMultiplier,
    waitingPerMinutePaise: r.waitingPerMinutePaise ?? WAITING_DEFAULTS.waitingPerMinutePaise,
    freeWaitSeconds: r.freeWaitSeconds ?? WAITING_DEFAULTS.freeWaitSeconds,
    maxWaitingPaise: r.maxWaitingPaise ?? WAITING_DEFAULTS.maxWaitingPaise,
    cancellationFeePaise: r.cancellationFeePaise,
    platformFeePaise: r.platformFeePaise,
  }));
}

export async function upsertFareRule(actor: string, body: z.infer<typeof fareUpsertSchema>) {
  const { expectedVersion, ...rule } = body;
  const before = await FareRule.findOne({
    cityId: body.cityId,
    serviceType: body.serviceType,
  }).lean();
  const fareConflict = () =>
    new AppError('VERSION_CONFLICT', 'Someone else changed this fare rule. Reload and try again.', 409);
  if (before && expectedVersion !== undefined && (before.version ?? 1) !== expectedVersion) throw fareConflict();
  const version = (before?.version ?? 0) + 1;
  let doc;
  try {
    doc = before
      ? await FareRule.findOneAndUpdate(
          // Compare-and-swap on the version we just read.
          { cityId: body.cityId, serviceType: body.serviceType, version: before.version },
          { ...rule, version },
          { returnDocument: 'after' },
        )
      : await FareRule.create({ ...rule, version });
  } catch (e: unknown) {
    if (e && typeof e === 'object' && (e as { code?: number }).code === 11000) throw fareConflict();
    throw e;
  }
  if (!doc) throw fareConflict();
  await AdminAuditLog.create({
    actor,
    action: 'fare.upsert',
    key: `fare:${body.serviceType}`,
    before,
    after: doc?.toObject(),
  });
  return doc;
}

export async function previewFare(body: z.infer<typeof farePreviewSchema>) {
  const rule = await FareRule.findOne({
    cityId: body.cityId,
    serviceType: body.serviceType,
  }).lean();
  if (!rule) throw new AppError('NOT_FOUND', 'Fare rule not found', 404);
  const city = await City.findById(body.cityId).select('pricing').lean();
  const pricing = readCityPricing(city?.pricing);

  // Same maths as the rider estimate (rides/fare.ts), incl. the city's price cap.
  const priced = priceTrip({ ...rule, waitingPerMinutePaise: rule.waitingPerMinutePaise ?? WAITING_DEFAULTS.waitingPerMinutePaise }, {
    distanceM: body.distanceM,
    durationSec: body.durationSec,
    waitingSec: body.waitingSec,
    maxWaitingPaise: rule.maxWaitingPaise ?? WAITING_DEFAULTS.maxWaitingPaise,
    nightMultiplier: body.isNight ? rule.nightMultiplier : 1,
    rushMultiplier: body.rushMultiplier,
    demandMultiplier: body.applySurge ? rule.surgeMultiplier : 1,
    maxMultiplier: pricing.maxMultiplier,
  });
  const fareBeforeMin = priced.farePaise;
  const total = Math.max(fareBeforeMin, rule.minimumFarePaise) + rule.platformFeePaise;

  return {
    currency: 'INR',
    breakdown: {
      baseFarePaise: rule.baseFarePaise,
      distancePaise: priced.distancePaise,
      timePaise: priced.timePaise,
      waitingPaise: priced.waitingPaise,
      nightApplied: body.isNight,
      surgeApplied: body.applySurge,
      nightMultiplier: rule.nightMultiplier,
      rushMultiplier: priced.rushMultiplier,
      surgeMultiplier: rule.surgeMultiplier,
      normalFarePaise: priced.normalFarePaise,
      priceMultiplier: priced.priceMultiplier,
      capped: priced.capped,
      maxMultiplier: pricing.maxMultiplier,
      beforeMinimumPaise: fareBeforeMin,
      minimumFarePaise: rule.minimumFarePaise,
      platformFeePaise: rule.platformFeePaise,
      totalPaise: total,
    },
    configVersion: rule.version,
  };
}

export async function listCommission(cityId?: string) {
  const filter = cityId ? { cityId } : {};
  const rules = await CommissionRule.find(filter).lean();
  return rules.map((r) => ({
    id: String(r._id),
    cityId: String(r.cityId),
    serviceType: r.serviceType,
    mode: r.mode,
    value: r.value,
    subscriptionPeriod: r.subscriptionPeriod,
    enabled: r.enabled,
    version: r.version,
  }));
}

export async function upsertCommission(actor: string, body: z.infer<typeof commissionUpsertSchema>) {
  const before = await CommissionRule.findOne({
    cityId: body.cityId,
    serviceType: body.serviceType,
    mode: body.mode,
  }).lean();
  const version = (before?.version ?? 0) + 1;
  const doc = await CommissionRule.findOneAndUpdate(
    { cityId: body.cityId, serviceType: body.serviceType, mode: body.mode },
    { ...body, version },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  );
  await AdminAuditLog.create({
    actor,
    action: 'commission.upsert',
    key: `commission:${body.mode}`,
    before,
    after: doc?.toObject(),
  });
  return doc;
}
