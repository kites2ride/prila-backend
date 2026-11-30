import { Types } from 'mongoose';
import { Pilot, Rider } from '../auth/model.js';
import { RideSearchSession } from '../nudges/model.js';
import { Ride } from '../rides/model.js';
import type { AreaFilter } from './model.js';

/** True when the filter actually narrows anything. */
export const hasArea = (a?: AreaFilter | null): a is AreaFilter =>
  Boolean(a && (a.cityId || (a.radiusKm !== undefined && a.centerLat !== undefined && a.centerLng !== undefined)));

const EARTH_KM = 6371.0088;
const rad = (d: number) => (d * Math.PI) / 180;

export function haversineKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const dLat = rad(bLat - aLat);
  const dLng = rad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.sqrt(h));
}

/**
 * Riders do not carry coordinates, so "where is this rider" = the newest of: the pickup of their last ride,
 * or the pickup of their last fare estimate (`ride_search_sessions`; this is what places riders who have
 * not booked yet). Riders with neither are unlocatable and never match a radius.
 */
async function lastKnownRiderLocations(ids: Types.ObjectId[]): Promise<Map<string, { lat: number; lng: number; at: number }>> {
  const best = new Map<string, { lat: number; lng: number; at: number }>();
  const offer = (id: unknown, coords: number[] | undefined, at: Date | undefined) => {
    if (!coords || coords.length < 2 || !at) return;
    const key = String(id);
    const t = at.getTime();
    const cur = best.get(key);
    if (!cur || t > cur.at) best.set(key, { lng: coords[0]!, lat: coords[1]!, at: t });
  };
  for (let i = 0; i < ids.length; i += 5000) {
    const chunk = ids.slice(i, i + 5000);
    const rides = await Ride.aggregate<{ _id: unknown; at: Date; coords: number[] }>(
      [
        { $match: { riderId: { $in: chunk } } },
        { $sort: { createdAt: -1 } },
        { $group: { _id: '$riderId', at: { $first: '$createdAt' }, coords: { $first: '$pickup.location.coordinates' } } },
      ],
      { allowDiskUse: true },
    );
    rides.forEach((r) => offer(r._id, r.coords, r.at));
    const sessions = await RideSearchSession.find({ riderId: { $in: chunk } })
      .select('riderId pickup checkedAt')
      .lean();
    sessions.forEach((s) => offer(s.riderId, s.pickup?.coordinates, s.checkedAt));
  }
  return best;
}

/** Narrow `userIds` to those inside the area. Order is preserved. */
export async function applyAreaFilter(role: 'rider' | 'pilot', userIds: string[], area?: AreaFilter | null): Promise<string[]> {
  if (!hasArea(area) || !userIds.length) return userIds;
  const keep = new Set(userIds);
  const ids = userIds.map((id) => new Types.ObjectId(id));

  if (area.cityId) {
    const city = new Types.ObjectId(area.cityId);
    const inCity =
      role === 'pilot'
        ? await Pilot.find({ _id: { $in: ids }, cityId: city }).distinct('_id')
        : await Rider.find({ _id: { $in: ids }, cityId: city }).distinct('_id');
    const set = new Set(inCity.map(String));
    return userIds.filter((id) => set.has(id));
  }

  const { centerLat, centerLng, radiusKm } = area as Required<Pick<AreaFilter, 'centerLat' | 'centerLng' | 'radiusKm'>>;
  if (role === 'pilot') {
    const near = await Pilot.find({
      _id: { $in: ids },
      location: { $geoWithin: { $centerSphere: [[centerLng, centerLat], radiusKm / EARTH_KM] } },
    }).distinct('_id');
    const set = new Set(near.map(String));
    return userIds.filter((id) => set.has(id));
  }
  const where = await lastKnownRiderLocations(ids);
  return userIds.filter((id) => {
    const w = where.get(id);
    return keep.has(id) && w !== undefined && haversineKm(centerLat, centerLng, w.lat, w.lng) <= radiusKm;
  });
}
