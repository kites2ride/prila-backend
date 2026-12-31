import type { z } from 'zod';
import { DEFAULT_DOCS } from '../modules/kyc/docs.js';
import {
  DEFAULT_STUDENT_PERK_SLIDES,
  appConfigCustomerValueSchema,
  appConfigPilotValueSchema,
  appUpdateValueSchema,
  dispatchValueSchema,
  homePromoValueSchema,
  matchingValueSchema,
  maintenanceValueSchema,
  supportValueSchema,
  surgeValueSchema,
  pilotQualityValueSchema,
  mapsValueSchema,
  zonesValueSchema,
} from '../modules/app/schemas.js';

export const defaultCustomerConfig: z.infer<typeof appConfigCustomerValueSchema> =
  appConfigCustomerValueSchema.parse({
    age: { minSignupAge: 17, studentMinAge: 17, studentMaxAge: 21 },
    flags: {
      wallet: false,
      parcel: true,
      logistics: true,
      online_payments: false,
      upi: false,
      coupons: false,
      student_coupon: false,
      prila_shakti: false,
      prila_shakti_strict: true,
      referrals: false,
      scheduled_rides: false,
      chat: false,
    },
    languages: ['en', 'te'],
    studentOffersEnabled: true,
    studentPromptMaxAge: 24,
    studentPerkSlides: DEFAULT_STUDENT_PERK_SLIDES,
    differentRideOtpPerRide: true,
    collectCancelFees: false,
    couponsEnabled: false,
    home: {
      tilesOrder: ['bike', 'auto', 'parcel', 'logistics'],
      recentPlacesEnabled: true,
      promoSectionEnabled: true,
    },
  });

export const defaultPilotConfig: z.infer<typeof appConfigPilotValueSchema> = appConfigPilotValueSchema.parse({
  flags: { wallet: true, chat: false },
  languages: ['en', 'te'],
  locationUpdateIntervalSec: 5,
  locationDistanceFilterM: 25,
  // Which documents each vehicle needs (ids come from the catalog in modules/kyc/docs.ts).
  kycDocumentsByVehicle: Object.fromEntries(
    Object.entries(DEFAULT_DOCS).map(([vehicle, docs]) => [
      vehicle,
      docs.map((d) => ({ id: d.id, label: d.label, required: d.required })),
    ]),
  ),
});

export const defaultMatching = matchingValueSchema.parse({});
export const defaultDispatch = dispatchValueSchema.parse({});
export const defaultSurge = surgeValueSchema.parse({});
export const defaultPilotQuality = pilotQualityValueSchema.parse({});
export const defaultSupport = supportValueSchema.parse({
  phone: '',
  whatsapp: '',
  sosNumbers: ['112'],
  termsUrl: 'https://prila.in/terms',
  privacyUrl: 'https://prila.in/privacy',
});
export const defaultMaintenance = maintenanceValueSchema.parse({ enabled: false });
export const defaultHomePromo = homePromoValueSchema.parse({});
export const defaultAppUpdate = appUpdateValueSchema.parse({
  customer: {
    android: { minBuild: 0, latestBuild: 1, storeUrl: '' },
    ios: { minBuild: 0, latestBuild: 1, storeUrl: '' },
  },
  pilot: {
    android: { minBuild: 0, latestBuild: 1, storeUrl: '' },
    ios: { minBuild: 0, latestBuild: 1, storeUrl: '' },
  },
});

export const defaultMaps = mapsValueSchema.parse({});
export const defaultZones = zonesValueSchema.parse({});
