import { createHmac } from 'node:crypto';
import { env } from '../../config/env.js';
import { haversineM } from '../rides/geo.js';
import { getDispatchConfig } from './config.js';
import { cellsInDisk, toCell } from './h3.js';
import { locationStore } from './locationStore.js';

export const NEARBY_MAX_PILOTS = 12;
export const NEARBY_FRESH_MS = 2 * 60 * 1000;
export const NEARBY_DEFAULT_RADIUS_KM = 5;
export const NEARBY_MAX_RADIUS_KM = 10;

export const NEARBY_SERVICE_TYPES = ['bike', 'auto', 'parcel', 'logistics'] as const;
export type NearbyServiceType = (typeof NEARBY_SERVICE_TYPES)[number];

/** Count of idle, fresh, KYC-approved, unpaused female pilots - mirrors the Shakthi candidate filter. */
export async function countShaktiPilotsNearby(input: {
  lat: number;
  lng: number;
  serviceType: NearbyServiceType;
  radiusKm?: number;
  now?: number;
}): Promise<number> {
  const cfg = await getDispatchConfig();
  const now = input.now ?? Date.now();
  const radiusM =
    Math.min(Math.max(input.radiusKm ?? NEARBY_DEFAULT_RADIUS_KM, 0.1), NEARBY_MAX_RADIUS_KM) * 1000;
  const allowed = new Set(vehicleTypesFor(input.serviceType));
  const edgeM = cfg.h3Resolution >= 9 ? 174 : cfg.h3Resolution === 8 ? 461 : 1220;
  const k = Math.min(15, Math.ceil(radiusM / (edgeM * 1.5)) + 1);
  const cells = cellsInDisk(toCell(input.lat, input.lng, cfg.h3Resolution), k);
  let n = 0;
  for (const p of locationStore.listByCells(cells)) {
    if (!p.online || p.status !== 'idle' || p.flaggedMocked) continue;
    if (now - p.updatedAt > NEARBY_FRESH_MS) continue;
    if (p.kycStatus && p.kycStatus !== 'approved') continue;
    if (p.gender !== 'female' || p.safetyPaused) continue;
    if (!p.vehicleType || !allowed.has(p.vehicleType)) continue;
    if (haversineM({ lat: input.lat, lng: input.lng }, { lat: p.lat, lng: p.lng }) > radiusM) continue;
    n += 1;
  }
  return n;
}

export type NearbyPilot = {
  id: string;
  lat: number;
  lng: number;
  heading: number;
  vehicleType: string;
};

/** Vehicle types that can be shown for a service. Parcel rides use bikes too. */
function vehicleTypesFor(service: NearbyServiceType): string[] {
  return service === 'parcel' ? ['parcel', 'bike'] : [service];
}

/**
 * Idle, online, fresh pilots around a point for the rider's pre-booking map.
 * Reads the in-memory LocationStore only (no Mongo). Returns real pilot ids: pass through
 * `toPublicNearby` before sending to a rider.
 */
export async function findNearbyPilots(input: {
  lat: number;
  lng: number;
  serviceType: NearbyServiceType;
  radiusKm?: number;
  now?: number;
}): Promise<NearbyPilot[]> {
  const cfg = await getDispatchConfig();
  const now = input.now ?? Date.now();
  const radiusM =
    Math.min(Math.max(input.radiusKm ?? NEARBY_DEFAULT_RADIUS_KM, 0.1), NEARBY_MAX_RADIUS_KM) * 1000;
  const allowed = new Set(vehicleTypesFor(input.serviceType));

  // Smallest H3 disk that covers the radius, then an exact distance filter.
  const edgeM = cfg.h3Resolution >= 9 ? 174 : cfg.h3Resolution === 8 ? 461 : 1220;
  const k = Math.min(15, Math.ceil(radiusM / (edgeM * 1.5)) + 1);
  const cells = cellsInDisk(toCell(input.lat, input.lng, cfg.h3Resolution), k);

  const found: Array<NearbyPilot & { distanceM: number }> = [];
  for (const p of locationStore.listByCells(cells)) {
    if (!p.online || p.status !== 'idle' || p.flaggedMocked) continue;
    if (now - p.updatedAt > NEARBY_FRESH_MS) continue;
    if (p.kycStatus && p.kycStatus !== 'approved') continue;
    if (!p.vehicleType || !allowed.has(p.vehicleType)) continue;
    const distanceM = haversineM({ lat: input.lat, lng: input.lng }, { lat: p.lat, lng: p.lng });
    if (distanceM > radiusM) continue;
    found.push({
      id: p.pilotId,
      lat: p.lat,
      lng: p.lng,
      heading: normaliseHeading(p.headingDeg),
      vehicleType: p.vehicleType,
      distanceM,
    });
  }

  found.sort((a, b) => a.distanceM - b.distanceM);
  return found.slice(0, NEARBY_MAX_PILOTS).map(({ distanceM: _d, ...rest }) => rest);
}

/** ~110 m: enough for "vehicles around you", too coarse to follow one pilot to their door. */
export const NEARBY_COORD_DECIMALS = 3;

function roundCoord(v: number): number {
  const f = 10 ** NEARBY_COORD_DECIMALS;
  return Math.round(v * f) / f;
}

/**
 * Opaque marker id: HMAC(pilotId, viewer + UTC day), truncated. Stable for one rider for one day (so the
 * map can animate a marker between polls), different for every other rider and every other day, and
 * never reversible to the real pilotId. Keyed from JWT_SECRET with domain separation (no extra env var).
 */
export function opaqueNearbyId(pilotId: string, viewerId: string, now: number = Date.now()): string {
  const day = new Date(now).toISOString().slice(0, 10);
  return createHmac('sha256', `prila:nearby-marker:v1:${env().JWT_SECRET}`)
    .update(`${viewerId}|${day}|${pilotId}`)
    .digest('base64url')
    .slice(0, 16);
}

/**
 * What a rider may see: opaque id, rounded position, heading bucketed to 15 degrees.
 * Use this on every rider-facing response; `findNearbyPilots` itself returns real pilot ids for internal use.
 */
export function toPublicNearby(pilots: NearbyPilot[], viewerId: string, now: number = Date.now()): NearbyPilot[] {
  return pilots.map((p) => ({
    id: opaqueNearbyId(p.id, viewerId, now),
    lat: roundCoord(p.lat),
    lng: roundCoord(p.lng),
    heading: (Math.round(p.heading / 15) * 15) % 360,
    vehicleType: p.vehicleType,
  }));
}

export function normaliseHeading(h: number | undefined | null): number {
  if (h == null || !Number.isFinite(h)) return 0;
  return ((h % 360) + 360) % 360;
}
