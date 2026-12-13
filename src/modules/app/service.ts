import { configCache } from '../../lib/cache.js';
import { effectiveDocsByVehicle } from '../kyc/docs.js';
import { buildCityTopic } from '../push/topics.js';
import { AppError } from '../../lib/errors.js';
import {
  AdminAuditLog,
  City,
  ConfigSingleton,
  ServiceType,
  Zone,
  type ConfigSingletonDoc,
} from './model.js';
import {
  configKeySchema,
  DEFAULT_STUDENT_PERK_SLIDES,
  studentPerkSlidesSchema,
  validateConfigValue,
  type StudentPerkSlide,
  type bootstrapQuerySchema,
} from './schemas.js';
import type { z } from 'zod';
import { serviceAreaFor } from '../zones/service.js';
import { getMapsConfig } from '../maps/config.js';
import { getDispatchConfig } from '../dispatch/config.js';
import { DEFAULT_AGE_CONFIG, type AgeConfig } from '../auth/age.js';

type ConfigKey = z.infer<typeof configKeySchema>;
type BootstrapQuery = z.infer<typeof bootstrapQuerySchema>;

async function getSingleton(key: ConfigKey): Promise<ConfigSingletonDoc | null> {
  const cacheKey = `cfg:${key}`;
  const cached = configCache.get<ConfigSingletonDoc>(cacheKey);
  if (cached) return cached;
  const doc = await ConfigSingleton.findOne({ key });
  if (doc) configCache.set(cacheKey, doc);
  return doc;
}

function ageConfigFrom(raw: unknown): AgeConfig {
  const r = (raw ?? {}) as Partial<AgeConfig>;
  const pick = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  return {
    minSignupAge: pick(r.minSignupAge, DEFAULT_AGE_CONFIG.minSignupAge),
    studentMinAge: pick(r.studentMinAge, DEFAULT_AGE_CONFIG.studentMinAge),
    studentMaxAge: pick(r.studentMaxAge, DEFAULT_AGE_CONFIG.studentMaxAge),
  };
}

/** Live age cutoffs (MIN_SIGNUP_AGE, STUDENT_MIN_AGE, STUDENT_MAX_AGE). Falls back to defaults if never set. */
export async function getAgeConfig(): Promise<AgeConfig> {
  const doc = await getSingleton('app_config_customer');
  return ageConfigFrom((doc?.value as { age?: unknown } | undefined)?.age);
}

export type CustomerOfferConfig = {
  studentOffersEnabled: boolean;
  studentPromptMaxAge: number;
  differentRideOtpPerRide: boolean;
  /** Global kill switch for admin-managed coupons. false = coupon endpoints and booking reject with COUPONS_DISABLED. */
  couponsEnabled: boolean;
  studentPerkSlides: StudentPerkSlide[];
};

/** Stored slides if they still validate, else the defaults (configs saved before this field existed, or bad data). */
function perkSlidesFrom(raw: unknown): StudentPerkSlide[] {
  const parsed = studentPerkSlidesSchema.safeParse(raw);
  return parsed.success && parsed.data.length > 0 ? parsed.data : DEFAULT_STUDENT_PERK_SLIDES;
}

function offerConfigFrom(v: Record<string, unknown> | undefined): CustomerOfferConfig {
  const age = v?.studentPromptMaxAge;
  return {
    studentOffersEnabled: v?.studentOffersEnabled !== false,
    studentPromptMaxAge: typeof age === 'number' && Number.isFinite(age) ? age : 24,
    differentRideOtpPerRide: v?.differentRideOtpPerRide === true,
    couponsEnabled: v?.couponsEnabled === true,
    studentPerkSlides: perkSlidesFrom(v?.studentPerkSlides),
  };
}

/** Student-offers switch + ride OTP mode, with defaults for configs saved before these fields existed. */
export async function getCustomerOfferConfig(): Promise<CustomerOfferConfig> {
  const doc = await getSingleton('app_config_customer');
  return offerConfigFrom(doc?.value as Record<string, unknown> | undefined);
}

/** Raw stored value for a config key (cached, invalidated on patch). undefined when never set. */
export async function getConfigValue(key: ConfigKey): Promise<unknown> {
  const doc = await getSingleton(key);
  return doc?.value;
}

export async function getConfig(key: ConfigKey) {
  const doc = await getSingleton(key);
  if (!doc) throw new AppError('NOT_FOUND', `Config ${key} not found`, 404);
  if (key === 'app_config_pilot') {
    // Show the admin what pilots actually get, not a stale stored list.
    const v = (doc.value ?? {}) as { kycDocumentsByVehicle?: Parameters<typeof effectiveDocsByVehicle>[0] };
    return { key: doc.key, version: doc.version, value: { ...v, kycDocumentsByVehicle: effectiveDocsByVehicle(v.kycDocumentsByVehicle) } };
  }
  if (key === 'app_config_customer') {
    // Older saved configs have no slides yet: show the admin the defaults the app is actually using.
    const v = (doc.value ?? {}) as Record<string, unknown>;
    return { key: doc.key, version: doc.version, value: { ...v, studentPerkSlides: perkSlidesFrom(v.studentPerkSlides) } };
  }
  return { key: doc.key, version: doc.version, value: doc.value };
}

export async function patchConfig(actor: string, key: ConfigKey, rawValue: unknown, expectedVersion?: number) {
  const value = validateConfigValue(key, rawValue);
  const existing = await ConfigSingleton.findOne({ key });
  const before = existing ? { version: existing.version, value: existing.value } : null;
  const version = (existing?.version ?? 0) + 1;
  const conflict = () =>
    new AppError('VERSION_CONFLICT', 'Someone else saved this setting first. Reload to see their change, then edit again.', 409);
  if (existing && expectedVersion !== undefined && existing.version !== expectedVersion) throw conflict();

  // Compare-and-swap: only replaces the exact version we read, so two admins cannot silently overwrite each other.
  let doc;
  try {
    doc = existing
      ? await ConfigSingleton.findOneAndUpdate({ key, version: existing.version }, { key, version, value }, { returnDocument: 'after' })
      : await ConfigSingleton.create({ key, version, value });
  } catch (e: unknown) {
    if (e && typeof e === 'object' && (e as { code?: number }).code === 11000) throw conflict();
    throw e;
  }
  if (!doc) throw conflict();

  configCache.invalidate(`cfg:${key}`);
  configCache.invalidatePrefix('bootstrap:');
  configCache.invalidatePrefix('update:');

  await AdminAuditLog.create({
    actor,
    action: 'config.patch',
    key,
    before,
    after: { version: doc!.version, value: doc!.value },
  });

  return { key: doc!.key, version: doc!.version, value: doc!.value };
}

function updateMode(minBuild: number, latestBuild: number, build: number) {
  if (minBuild > 0 && build < minBuild) return 'required' as const;
  if (latestBuild > 0 && build < latestBuild) return 'optional' as const;
  return 'none' as const;
}

export async function getUpdatePolicy(app: 'customer' | 'pilot', platform: 'android' | 'ios' | 'web', build: number) {
  const cacheKey = `update:${app}:${platform}`;
  const cached = configCache.get<{ minBuild: number; latestBuild: number; storeUrl: string }>(cacheKey);
  let policy = cached;
  if (!policy) {
    const doc = await getSingleton('app_update');
    const value = (doc?.value ?? {}) as Record<string, Record<string, { minBuild: number; latestBuild: number; storeUrl: string }>>;
    const plat = platform === 'web' ? 'android' : platform;
    policy = value[app]?.[plat] ?? { minBuild: 0, latestBuild: 0, storeUrl: '' };
    configCache.set(cacheKey, policy);
  }
  return {
    ...policy,
    mode: updateMode(policy.minBuild, policy.latestBuild, build),
  };
}

export async function resolveCity(lat?: number, lng?: number) {
  if (lat === undefined || lng === undefined) {
    const first = await City.findOne({ enabled: true }).lean();
    return first;
  }

  const zone = await Zone.findOne({
    enabled: true,
    polygon: {
      $geoIntersects: {
        $geometry: { type: 'Point', coordinates: [lng, lat] },
      },
    },
  }).lean();

  if (zone) {
    return City.findById(zone.cityId).lean();
  }

  return City.findOne({
    enabled: true,
    center: {
      $near: {
        $geometry: { type: 'Point', coordinates: [lng, lat] },
        $maxDistance: 50_000,
      },
    },
  }).lean();
}

type PromoSlot = {
  enabled?: boolean;
  audience?: string;
  cityIds?: string[];
  startsAt?: string;
  endsAt?: string;
  [k: string]: unknown;
};

/** Server-side gate: schedule window + city audience. Apps get `{ enabled: false }` when not live. */
function activePromo(raw: unknown, cityId: string | undefined, now = Date.now()) {
  const off = { enabled: false };
  const slot = raw as PromoSlot | undefined;
  if (!slot || slot.enabled !== true) return off;
  if (slot.startsAt && now < Date.parse(slot.startsAt)) return off;
  if (slot.endsAt && now >= Date.parse(slot.endsAt)) return off;
  if (slot.audience === 'city' && !(cityId && slot.cityIds?.includes(cityId))) return off;
  const { startsAt: _s, endsAt: _e, cityIds: _c, ...publicFields } = slot;
  return publicFields;
}

export async function bootstrap(query: BootstrapQuery) {
  const cacheKey = `bootstrap:${query.app}:${query.platform}:${query.build}:${query.lat ?? ''}:${query.lng ?? ''}`;
  const cached = configCache.get<unknown>(cacheKey);
  if (cached) return cached;

  const [customerCfg, pilotCfg, matching, support, maintenance, promo] = await Promise.all([
    getSingleton('app_config_customer'),
    getSingleton('app_config_pilot'),
    getSingleton('matching'),
    getSingleton('support'),
    getSingleton('maintenance'),
    getSingleton('home_promo'),
  ]);

  const appCfg = query.app === 'customer' ? customerCfg : pilotCfg;
  const mapsCfg = await getMapsConfig();
  const update = await getUpdatePolicy(query.app, query.platform, query.build);
  const city = await resolveCity(query.lat, query.lng);

  type ServiceKind = 'bike' | 'auto' | 'parcel' | 'logistics';
  const cityServiceTypes = (city?.services ?? []).filter((s): s is ServiceKind =>
    ['bike', 'auto', 'parcel', 'logistics'].includes(s),
  );
  const serviceFilter =
    cityServiceTypes.length > 0
      ? { enabled: true as const, type: { $in: cityServiceTypes } }
      : { enabled: true as const };

  const services = await ServiceType.find(serviceFilter).sort({ order: 1 }).lean();

  const appValue = (appCfg?.value ?? {}) as Record<string, unknown>;
  const matchingValue = (matching?.value ?? {}) as Record<string, unknown>;
  const dispatchCfg = await getDispatchConfig();
  const supportValue = (support?.value ?? {}) as Record<string, unknown>;
  const maintenanceValue = (maintenance?.value ?? { enabled: false }) as {
    enabled: boolean;
    message?: string;
  };
  const promoValue = (promo?.value ?? {}) as Record<string, unknown>;

  const payload = {
    version: appCfg?.version ?? 1,
    maintenance: {
      enabled: Boolean(maintenanceValue.enabled),
      message: maintenanceValue.message,
    },
    update,
    flags: (appValue.flags as Record<string, boolean>) ?? {},
    city: city
      ? {
          id: String(city._id),
          slug: city.slug,
          name: city.name,
          shakthiEnabled: city.shakthiEnabled === true,
          services: services.map((s) => ({
            type: s.type,
            name: s.name,
            iconUrl: s.iconUrl,
            order: s.order,
            capacity: s.capacity,
            maxWeightKg: s.maxWeightKg,
            minWeightKg: s.minWeightKg,
          })),
        }
      : null,
    /** Display hint only — server enforces on estimate / book / go-online. null when no location sent. */
    serviceArea:
      query.lat !== undefined && query.lng !== undefined
        ? await serviceAreaFor(query.app, { lat: query.lat, lng: query.lng })
        : null,
    home: query.app === 'customer' ? appValue.home : undefined,
    /** Customer only: age cutoffs so the app stays in sync without a release. Server re-checks everything. */
    age: query.app === 'customer' ? ageConfigFrom(appValue.age) : undefined,
    customerOffers: query.app === 'customer' ? offerConfigFrom(appValue) : undefined,
    /** Customer only: master switch for coupons (also inside customerOffers). */
    couponsEnabled: query.app === 'customer' ? appValue.couponsEnabled === true : undefined,
    /** Client hints for the search screen (server still enforces min chars). */
    maps: {
      autocompleteMinChars: mapsCfg.autocompleteMinChars,
      autocompleteDebounceMs: mapsCfg.autocompleteDebounceMs,
    },
    matchingHints: {
      acceptTimeoutSec: matchingValue.acceptTimeoutSec ?? 15,
      searchRadiusM: matchingValue.searchRadiusM ?? 3000,
      maxSearchTimeSec: matchingValue.maxSearchTimeSec ?? 120,
      boostStepPaise: dispatchCfg.boostStepPaise,
      boostMaxPaise: dispatchCfg.boostMaxPaise,
    },
    support: supportValue,
    languages: (appValue.languages as string[]) ?? ['en', 'te'],
    topics: {
      city: city ? buildCityTopic(city.slug, query.app) : undefined,
      segments: [] as string[],
    },
    kycDocuments:
      query.app === 'pilot'
        ? effectiveDocsByVehicle(appValue.kycDocumentsByVehicle as Parameters<typeof effectiveDocsByVehicle>[0])
        : undefined,
    promo: activePromo(promoValue[query.app], city ? String(city._id) : undefined),
    location:
      query.app === 'pilot'
        ? {
            updateIntervalSec: (appValue.locationUpdateIntervalSec as number) ?? 5,
            distanceFilterM: (appValue.locationDistanceFilterM as number) ?? 25,
          }
        : undefined,
  };

  configCache.set(cacheKey, payload);
  return payload;
}

export async function writeAudit(actor: string, action: string, meta?: unknown) {
  await AdminAuditLog.create({ actor, action, meta });
}

/** Coupons master switch (AppConfig customer). Cached with the config; flips instantly when the admin saves. */
export async function getCouponsEnabled(): Promise<boolean> {
  const doc = await getSingleton('app_config_customer');
  return (doc?.value as { couponsEnabled?: unknown } | undefined)?.couponsEnabled === true;
}
