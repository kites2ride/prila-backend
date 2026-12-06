/**
 * Thin Google client (Places API New, Routes API, Geocoding API).
 *
 * Rules:
 *  - Every Places / Routes call sends an X-Goog-FieldMask (we pay only for what we read).
 *  - The key goes in the X-Goog-Api-Key header. Geocoding only accepts `key=` in the
 *    query string, so that URL is never logged or put into errors.
 *  - Errors expose the Google status code only (GoogleError.status), never bodies/URLs.
 */
import { googleKey } from './config.js';
import { usage, type MapsOp } from './usage.js';

const PLACES = 'https://places.googleapis.com/v1';
const ROUTES = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const GEOCODE = 'https://maps.googleapis.com/maps/api/geocode/json';

export const FIELD_MASKS = {
  autocomplete:
    'suggestions.placePrediction.placeId,' +
    'suggestions.placePrediction.structuredFormat.mainText.text,' +
    'suggestions.placePrediction.structuredFormat.secondaryText.text,' +
    'suggestions.placePrediction.distanceMeters',
  // Essentials SKU only. displayName (Pro SKU) is skipped on purpose: the app already
  // has the place name from the autocomplete suggestion's mainText.
  placeDetails: 'location,formattedAddress',
  computeRoutes: 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline',
} as const;

export class GoogleError extends Error {
  constructor(
    readonly op: MapsOp,
    /** Google status (e.g. PERMISSION_DENIED, OVER_QUERY_LIMIT) or TIMEOUT / NETWORK / HTTP_<n>. */
    readonly status: string,
    readonly httpStatus = 0,
    /** Google's own explanation (e.g. "Places API (New) has not been used in project..."). Server logs only. */
    readonly detail = '',
  ) {
    super(`google ${op} failed: ${status}`);
    this.name = 'GoogleError';
  }
}

type LatLng = { lat: number; lng: number };

async function call(op: MapsOp, url: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
  usage.google(op);
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    usage.error(op);
    const name = err instanceof Error ? err.name : '';
    throw new GoogleError(op, name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'NETWORK');
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    usage.error(op);
    const err = (body as { error?: { status?: string; message?: string } } | null)?.error;
    throw new GoogleError(op, err?.status ?? `HTTP_${res.status}`, res.status, String(err?.message ?? '').slice(0, 300));
  }
  return body;
}

function headers(fieldMask: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'X-Goog-Api-Key': googleKey(),
    'X-Goog-FieldMask': fieldMask,
  };
}

/** Bounding rectangle of a circle (for Places locationRestriction, which has no circle form). */
function boundingBox(c: LatLng, radiusM: number) {
  const dLat = radiusM / 111_320;
  const dLng = radiusM / (111_320 * Math.max(0.01, Math.cos((c.lat * Math.PI) / 180)));
  return {
    low: { latitude: Math.max(-90, c.lat - dLat), longitude: Math.max(-180, c.lng - dLng) },
    high: { latitude: Math.min(90, c.lat + dLat), longitude: Math.min(180, c.lng + dLng) },
  };
}

export type Suggestion = { placeId: string; mainText: string; secondaryText: string; distanceM?: number };

export async function autocomplete(input: {
  q: string;
  sessionToken: string;
  bias: LatLng;
  biasRadiusM: number;
  /** true = hard-limit results to the circle (locationRestriction); false = soft locationBias. */
  restrict?: boolean;
  languageCode: string;
  regionCode: string;
  timeoutMs: number;
}): Promise<Suggestion[]> {
  const circle = {
    circle: {
      center: { latitude: input.bias.lat, longitude: input.bias.lng },
      radius: input.biasRadiusM,
    },
  };
  const body = {
    input: input.q,
    sessionToken: input.sessionToken,
    languageCode: input.languageCode,
    regionCode: input.regionCode.toLowerCase(),
    includedRegionCodes: [input.regionCode.toLowerCase()],
    // origin makes Google return distanceMeters so we can sort nearest-first.
    origin: { latitude: input.bias.lat, longitude: input.bias.lng },
    // Places API (New): locationBias takes a circle, but locationRestriction accepts ONLY a rectangle
    // (a circle there returns 400 INVALID_ARGUMENT). Use the circle's bounding box for the hard limit.
    ...(input.restrict ? { locationRestriction: { rectangle: boundingBox(input.bias, input.biasRadiusM) } } : { locationBias: circle }),
  };
  const json = (await call(
    'autocomplete',
    `${PLACES}/places:autocomplete`,
    { method: 'POST', headers: headers(FIELD_MASKS.autocomplete), body: JSON.stringify(body) },
    input.timeoutMs,
  )) as {
    suggestions?: Array<{
      placePrediction?: {
        placeId?: string;
        distanceMeters?: number;
        structuredFormat?: { mainText?: { text?: string }; secondaryText?: { text?: string } };
      };
    }>;
  } | null;

  const out: Suggestion[] = [];
  for (const s of json?.suggestions ?? []) {
    const p = s.placePrediction;
    if (!p?.placeId) continue; // query predictions are not requested; skip anything partial
    out.push({
      placeId: p.placeId,
      mainText: p.structuredFormat?.mainText?.text ?? '',
      secondaryText: p.structuredFormat?.secondaryText?.text ?? '',
      distanceM: typeof p.distanceMeters === 'number' ? p.distanceMeters : undefined,
    });
  }
  return out;
}

export type PlaceDetails = { placeId: string; lat: number; lng: number; address: string };

/** placeId must already be validated (charset) by the caller — it goes into the URL path. */
export async function placeDetails(input: {
  placeId: string;
  sessionToken?: string;
  languageCode: string;
  regionCode: string;
  timeoutMs: number;
}): Promise<PlaceDetails | null> {
  const qs = new URLSearchParams({ languageCode: input.languageCode, regionCode: input.regionCode.toLowerCase() });
  if (input.sessionToken) qs.set('sessionToken', input.sessionToken);
  let json: { location?: { latitude?: number; longitude?: number }; formattedAddress?: string } | null;
  try {
    json = (await call(
      'placeDetails',
      `${PLACES}/places/${encodeURIComponent(input.placeId)}?${qs.toString()}`,
      { method: 'GET', headers: headers(FIELD_MASKS.placeDetails) },
      input.timeoutMs,
    )) as typeof json;
  } catch (err) {
    // Unknown / stale place id is a client problem, not an outage.
    if (err instanceof GoogleError && (err.status === 'NOT_FOUND' || err.status === 'INVALID_ARGUMENT')) {
      return null;
    }
    throw err;
  }
  const lat = json?.location?.latitude;
  const lng = json?.location?.longitude;
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;
  return { placeId: input.placeId, lat, lng, address: json?.formattedAddress ?? '' };
}

/** @returns best human address, or null when Google has nothing for this point. */
export async function reverseGeocode(input: {
  lat: number;
  lng: number;
  languageCode: string;
  timeoutMs: number;
}): Promise<string | null> {
  const qs = new URLSearchParams({
    latlng: `${input.lat},${input.lng}`,
    language: input.languageCode,
    key: googleKey(),
  });
  // Geocoding has no field mask; it is a flat per-request price.
  const json = (await call('reverseGeocode', `${GEOCODE}?${qs.toString()}`, { method: 'GET' }, input.timeoutMs)) as {
    status?: string;
    results?: Array<{ formatted_address?: string; types?: string[] }>;
  } | null;

  const status = json?.status ?? 'UNKNOWN_ERROR';
  if (status === 'ZERO_RESULTS') return null;
  if (status !== 'OK') {
    usage.error('reverseGeocode');
    throw new GoogleError('reverseGeocode', status, 0, String((json as { error_message?: string } | null)?.error_message ?? '').slice(0, 300));
  }
  // Skip plus-code-only results ("XQ9+2V Hanamkonda") — not useful to riders.
  // Address results can also START with a plus code ("692V+94P, Main Rd, Huzurabad…") when the spot has
  // no street number; strip it, and skip results that are nothing but a code.
  for (const r of json?.results ?? []) {
    if (!r.formatted_address || (r.types ?? []).includes('plus_code')) continue;
    const cleaned = stripLeadingPlusCode(r.formatted_address);
    if (cleaned) return cleaned;
  }
  return null;
}

const LEADING_PLUS_CODE = /^[23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{2,3}\s*(?:,\s*|\s+|$)/i;

/** "6C29+C67, Ranganayakula Gutta Rd, Karimnagar" → "Ranganayakula Gutta Rd, Karimnagar"; code-only → "". */
export function stripLeadingPlusCode(address: string): string {
  return address.trim().replace(LEADING_PLUS_CODE, '').trim();
}

export type TravelMode = 'DRIVE' | 'TWO_WHEELER';
export type RouteResult = {
  distanceM: number;
  /** With live traffic when trafficAware, else typical time. */
  durationSec: number;
  /** Time without traffic (only returned when trafficAware). */
  staticDurationSec: number | null;
  polyline: string | null;
};

/** @returns null when Google finds no route between the points. */
export async function computeRoute(input: {
  origin: LatLng;
  destination: LatLng;
  travelMode: TravelMode;
  trafficAware: boolean;
  languageCode: string;
  regionCode: string;
  timeoutMs: number;
}): Promise<RouteResult | null> {
  const wp = (p: LatLng) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });
  const body = {
    origin: wp(input.origin),
    destination: wp(input.destination),
    travelMode: input.travelMode,
    routingPreference: input.trafficAware ? 'TRAFFIC_AWARE' : 'TRAFFIC_UNAWARE',
    computeAlternativeRoutes: false,
    units: 'METRIC',
    languageCode: input.languageCode,
    regionCode: input.regionCode.toLowerCase(),
  };
  const json = (await call(
    'computeRoutes',
    ROUTES,
    {
      method: 'POST',
      // staticDuration only when traffic-aware (that call is already on the pricier SKU).
      headers: headers(input.trafficAware ? `${FIELD_MASKS.computeRoutes},routes.staticDuration` : FIELD_MASKS.computeRoutes),
      body: JSON.stringify(body),
    },
    input.timeoutMs,
  )) as {
    routes?: Array<{ distanceMeters?: number; duration?: string; staticDuration?: string; polyline?: { encodedPolyline?: string } }>;
  } | null;

  const r = json?.routes?.[0];
  if (!r) return null;
  // proto3 JSON omits zero values: same/very close points give no distanceMeters.
  const secs = (v?: string) => {
    const n = Number.parseInt((v ?? '0s').replace(/s$/, ''), 10);
    return Number.isFinite(n) ? Math.max(0, n) : 0;
  };
  return {
    distanceM: Math.max(0, Math.round(r.distanceMeters ?? 0)),
    durationSec: secs(r.duration),
    staticDurationSec: r.staticDuration ? secs(r.staticDuration) : null,
    polyline: r.polyline?.encodedPolyline ?? null,
  };
}

export type FoundPlace = { name: string; formattedAddress: string; lat: number; lng: number };

/** Roughly Telangana. A soft bias so "Nekkonda" finds the Warangal-district town first. */
const TELANGANA = { low: { latitude: 15.8, longitude: 77.2 }, high: { latitude: 19.95, longitude: 81.8 } };

/** Places Text Search (New): top towns / places in India for the admin "Add city" box. Admin-only, low volume. */
export async function searchText(input: {
  q: string;
  languageCode: string;
  timeoutMs: number;
  max?: number;
  /** Ranks towns near here first (the launch city), so "Nekkonda" means the one next to our city. */
  near?: LatLng | null;
}): Promise<FoundPlace[]> {
  const json = (await call(
    'searchText',
    `${PLACES}/places:searchText`,
    {
      method: 'POST',
      headers: headers('places.displayName.text,places.formattedAddress,places.location'),
      body: JSON.stringify({
        textQuery: input.q,
        languageCode: input.languageCode,
        regionCode: 'in',
        maxResultCount: input.max ?? 5,
        locationBias: input.near
          ? { circle: { center: { latitude: input.near.lat, longitude: input.near.lng }, radius: 50_000 } }
          : { rectangle: { low: TELANGANA.low, high: TELANGANA.high } },
      }),
    },
    input.timeoutMs,
  )) as { places?: Array<{ displayName?: { text?: string }; formattedAddress?: string; location?: { latitude?: number; longitude?: number } }> } | null;
  const out: FoundPlace[] = [];
  for (const p of json?.places ?? []) {
    const lat = p.location?.latitude;
    const lng = p.location?.longitude;
    if (typeof lat !== 'number' || typeof lng !== 'number') continue;
    out.push({ name: p.displayName?.text ?? '', formattedAddress: p.formattedAddress ?? '', lat, lng });
  }
  return out;
}

/** Geocoding API, forward: a plain town name to coordinates (India only, Telangana-biased). */
export async function forwardGeocode(input: {
  q: string;
  languageCode: string;
  timeoutMs: number;
  max?: number;
  near?: LatLng | null;
}): Promise<FoundPlace[]> {
  // soft bias box (~65 km each way) around the launch city, else Telangana
  const box = input.near
    ? `${input.near.lat - 0.6},${input.near.lng - 0.6}|${input.near.lat + 0.6},${input.near.lng + 0.6}`
    : `${TELANGANA.low.latitude},${TELANGANA.low.longitude}|${TELANGANA.high.latitude},${TELANGANA.high.longitude}`;
  const qs = new URLSearchParams({
    address: input.q,
    components: 'country:IN',
    region: 'in',
    language: input.languageCode,
    bounds: box,
    key: googleKey(),
  });
  const json = (await call('forwardGeocode', `${GEOCODE}?${qs.toString()}`, { method: 'GET' }, input.timeoutMs)) as {
    status?: string;
    error_message?: string;
    results?: Array<{
      formatted_address?: string;
      types?: string[];
      geometry?: { location?: { lat?: number; lng?: number } };
      address_components?: Array<{ long_name?: string; types?: string[] }>;
    }>;
  } | null;
  const status = json?.status ?? 'UNKNOWN_ERROR';
  if (status === 'ZERO_RESULTS') return [];
  if (status !== 'OK') {
    usage.error('forwardGeocode');
    throw new GoogleError('forwardGeocode', status, 0, String(json?.error_message ?? '').slice(0, 300));
  }
  const out: FoundPlace[] = [];
  // A typo ("Zzqxjkvw") makes Google answer with the whole country or state. That is never a town centre.
  const towns = (json?.results ?? []).filter((r) => !(r.types ?? []).some((t) => t === 'country' || t === 'administrative_area_level_1'));
  for (const r of towns.slice(0, input.max ?? 5)) {
    const lat = r.geometry?.location?.lat;
    const lng = r.geometry?.location?.lng;
    if (typeof lat !== 'number' || typeof lng !== 'number') continue;
    const comps = r.address_components ?? [];
    const pick = (t: string) => comps.find((c) => (c.types ?? []).includes(t))?.long_name;
    const name = pick('locality') ?? pick('sublocality') ?? pick('administrative_area_level_3') ?? comps[0]?.long_name ?? '';
    out.push({ name, formattedAddress: r.formatted_address ?? '', lat, lng });
  }
  return out;
}
