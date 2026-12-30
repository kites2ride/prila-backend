/**
 * What a pilot may still see of a place once the ride is over: the area ("Hanamkonda, Warangal"), never the house,
 * shop or street, and coordinates rounded to ~1 km. During the trip the pilot gets the exact place.
 */
type Place = {
  name?: string | null;
  address?: string | null;
  location?: { type?: string; coordinates?: number[] | null } | null;
};

const COUNTRY = /^(india|भारत|భారతదేశం|ఇండియా)$/i;
const STATE = /^(telangana|andhra pradesh|ts|tg|ap|తెలంగాణ|ఆంధ్రప్రదేశ్|ఆంధ్ర ప్రదేశ్)$/i;
/** A part that names a street or a building rather than an area. */
const TOO_EXACT = /\d|\b(road|rd|street|st|lane|ln|cross|gali|house|flat|floor|plot|door|apartments?|residency|towers?|h\.?\s?no)\b|రోడ్|వీధి/i;

/** "D-Mart, Hunter Rd, Hanamkonda, Warangal, Telangana 506001, India" -> "Hanamkonda, Warangal"; '' when unsure. */
export function areaOf(address?: string | null): string {
  const parts = (address ?? '')
    .split(',')
    .map((p) => p.replace(/\b\d{3}\s?\d{3}\b/g, '').trim()) // PIN code
    .filter((p) => p && !COUNTRY.test(p) && !STATE.test(p));
  // The first part is the most exact one (house / shop); keep it only when it is all there is.
  const area = parts.length === 1 ? parts : parts.slice(Math.max(1, parts.length - 2));
  return area.filter((p) => !TOO_EXACT.test(p)).join(', ');
}

export function pastPlaceForPilot<T extends Place | null | undefined>(place: T): T {
  if (!place) return place;
  const coords = place.location?.coordinates;
  return {
    name: areaOf(place.address),
    address: '',
    ...(coords ? { location: { type: 'Point', coordinates: coords.map((c) => Math.round(c * 100) / 100) } } : {}),
  } as unknown as T;
}
