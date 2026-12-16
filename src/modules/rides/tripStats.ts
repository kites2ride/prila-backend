import { haversineM } from './geo.js';

/**
 * Actual distance / time of a finished trip, from the sampled breadcrumbs ([lng, lat, epochMs]) plus the pilot's
 * last known position. With fewer than two points there is nothing to measure, so the quoted distance is used
 * and flagged as such (never a silent 0).
 */
export function summarizeTrip(input: {
  breadcrumbs?: number[][] | null;
  finalPoint?: { lat: number; lng: number } | null;
  startedAt?: Date | null;
  endedAt: Date;
  quotedDistanceM: number;
}): { actualDistanceMeters: number; actualDurationSec: number; actualDistanceSource: 'breadcrumbs' | 'quoted' } {
  const pts: Array<{ lat: number; lng: number }> = [];
  for (const c of input.breadcrumbs ?? []) {
    if (c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1])) pts.push({ lng: c[0]!, lat: c[1]! });
  }
  if (input.finalPoint) pts.push(input.finalPoint);

  let metres = 0;
  for (let i = 1; i < pts.length; i++) metres += haversineM(pts[i - 1]!, pts[i]!);

  const durationSec = input.startedAt
    ? Math.max(0, Math.round((input.endedAt.getTime() - input.startedAt.getTime()) / 1000))
    : 0;
  return pts.length >= 2
    ? { actualDistanceMeters: Math.round(metres), actualDurationSec: durationSec, actualDistanceSource: 'breadcrumbs' }
    : { actualDistanceMeters: Math.round(input.quotedDistanceM), actualDurationSec: durationSec, actualDistanceSource: 'quoted' };
}
