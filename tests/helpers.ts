import os from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach } from 'vitest';
import { loadEnv, resetEnvCache } from '../src/config/env.js';
import { connectDb, disconnectDb } from '../src/lib/db.js';
import { configCache } from '../src/lib/cache.js';
import { buildApp, type AppInstance } from '../src/app.js';
import {
  City,
  CommissionRule,
  ConfigSingleton,
  FareRule,
  ServiceType,
} from '../src/modules/app/model.js';
import {
  defaultAppUpdate,
  defaultCustomerConfig,
  defaultDispatch,
  defaultHomePromo,
  defaultMaintenance,
  defaultMatching,
  defaultPilotConfig,
  defaultSupport,
  defaultSurge,
  defaultPilotQuality,
} from '../src/seeds/defaults.js';
import { OtpChallenge, OtpPhoneLimit, OtpSmsDailyCounter, Pilot, RefreshToken, Rider } from '../src/modules/auth/model.js';
import { AdminAuditLog } from '../src/modules/app/model.js';

let mongo: MongoMemoryServer;
export let app: AppInstance;

/** A rider who finished Basic Details (booking needs it). Spread into `Rider.create({ ...DONE_PROFILE, phone })`. */
export const DONE_PROFILE = { name: 'Test Rider', gender: 'male' as const, dob: new Date('2000-01-01T00:00:00Z') };
/** Customer OTP logins in tests get a finished profile unless a test turns this off to exercise the onboarding gate. */
export const profileFill = { on: true };

export async function seedMinimal() {
  await City.create({
    name: 'Warangal',
    slug: 'warangal',
    enabled: true,
    center: { type: 'Point', coordinates: [79.5941, 17.9689] },
    services: ['bike', 'auto', 'parcel', 'logistics'],
  });
  await ServiceType.create([
    { type: 'bike', name: 'Bike Ride', order: 1, enabled: true, capacity: 1 },
    { type: 'auto', name: 'Auto Ride', order: 2, enabled: true, capacity: 3 },
    { type: 'parcel', name: 'Parcel', order: 3, enabled: true, capacity: 1, maxWeightKg: 5 },
    { type: 'logistics', name: 'Logistics', order: 4, enabled: true, capacity: 1, minWeightKg: 5.001 },
  ]);
  const configs = [
    { key: 'app_config_customer' as const, value: defaultCustomerConfig },
    { key: 'app_config_pilot' as const, value: defaultPilotConfig },
    { key: 'app_update' as const, value: defaultAppUpdate },
    { key: 'home_promo' as const, value: defaultHomePromo },
    { key: 'matching' as const, value: defaultMatching },
    // Fake-trip checks (min duration / movement) are OFF for the legacy suites, whose rides complete instantly without
    // moving; tests/trip-integrity.test.ts switches them on explicitly.
    { key: 'dispatch' as const, value: { ...defaultDispatch, minTripDurationSec: 0, minTripMovementM: 0 } },
    { key: 'surge' as const, value: defaultSurge },
    { key: 'pilot_quality' as const, value: defaultPilotQuality },
    { key: 'support' as const, value: defaultSupport },
    { key: 'maintenance' as const, value: defaultMaintenance },
  ];
  for (const c of configs) {
    await ConfigSingleton.create({ key: c.key, version: 1, value: c.value });
  }
  const city = await City.findOne({ slug: 'warangal' });
  if (city) {
    await CommissionRule.create({
      cityId: city._id,
      serviceType: 'all',
      mode: 'percentage',
      value: 1500, // 15% (basis points)
      enabled: true,
      version: 1,
    });
  }
}

export function setupTestApp() {
  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    resetEnvCache();
    loadEnv({
      NODE_ENV: 'test',
      MONGODB_URI: mongo.getUri(),
      JWT_SECRET: 'test-jwt-secret-key-32chars!!',
      ADMIN_LOGINS: JSON.stringify({ 'ops@prila.local': 'adminpass' }),
      ALLOW_OTP_DEBUG: 'true',
      OTP_RESEND_COOLDOWN_SEC: '0', // suites log the same phone in repeatedly; tests/otp-sms.test.ts covers the cooldown
      OTP_IP_MAX_PER_HOUR: '100000',
      OTP_MAX_SENDS_PER_DAY: '100000', // suites re-login the same phones; tests/otp-daily-caps.test.ts covers the 24h caps
      OTP_MAX_FAILED_PER_DAY: '100000',
      PAYOUT_ENC_KEY: Buffer.alloc(32, 7).toString('base64'),
      CORS_ORIGINS: 'http://localhost:5173',
      LOG_LEVEL: 'silent',
      R2_ACCOUNT_ID: '', // never touch real object storage from tests (local .env may hold real keys)
      R2_ACCESS_KEY_ID: '',
      R2_SECRET_ACCESS_KEY: '',
      R2_BUCKET: '',
      R2_PUBLIC_BASE_URL: '',
      UPLOADS_DIR: path.join(os.tmpdir(), 'prila-test-uploads'),
      PUBLIC_BASE_URL: 'http://cdn.test',
      GOOGLE_MAPS_SERVER_KEY: '', // never call Google from tests (maps tests mock fetch)
      SMS_PROVIDER: 'console', // never send real OTP SMS from tests (local .env may hold live MSG91 keys)
      MSG91_AUTH_KEY: '',
      MSG91_TEMPLATE_ID: '',
    });
    await connectDb();
    app = await buildApp({ logger: false });
    await app.ready();
    const rawInject = app.inject.bind(app) as (...a: unknown[]) => Promise<{ statusCode: number; json: () => { data?: { accessToken?: string } } }>;
    (app as unknown as { inject: unknown }).inject = async (opts: unknown, ...rest: unknown[]) => {
      const res = await rawInject(opts, ...rest);
      const o = opts as { url?: string; payload?: { app?: string } } | undefined;
      if (profileFill.on && o?.url?.endsWith('/auth/otp/verify') && o.payload?.app === 'customer' && res.statusCode === 200) {
        const sub = (app.jwt.decode(res.json().data!.accessToken!) as { sub: string }).sub;
        await Rider.updateOne({ _id: sub, $or: [{ name: { $exists: false } }, { name: null }, { name: '' }] } as never, { $set: DONE_PROFILE });
      }
      return res;
    };
    // The in-memory DB builds 2dsphere indexes lazily; city / zone / pilot geo queries ($near, $geoNear) fail without them.
    const [{ City, Zone }, { Pilot }, { Ride }] = await Promise.all([
      import('../src/modules/app/model.js'),
      import('../src/modules/auth/model.js'),
      import('../src/modules/rides/model.js'),
    ]);
    await Promise.all([City, Zone, Pilot, Ride].map((m) => m.createIndexes()));
  });

  beforeEach(async () => {
    configCache.clear();
    const { clearMapsCaches } = await import('../src/modules/maps/service.js');
    const { resetLimiter } = await import('../src/modules/maps/limiter.js');
    const { usage } = await import('../src/modules/maps/usage.js');
    clearMapsCaches();
    resetLimiter();
    usage.reset();
    const { locationStore } = await import('../src/modules/dispatch/locationStore.js');
    locationStore.clear();
    const { _resetActiveTripCaches } = await import('../src/modules/rides/activeTrip.js');
    _resetActiveTripCaches();
    const { _resetSurgeForTests } = await import('../src/modules/dispatch/surge.js');
    _resetSurgeForTests();
    const { Ride, RideQuote } = await import('../src/modules/rides/model.js');
    const { LedgerEntry, PilotWallet, PayoutRequest } = await import('../src/modules/ledger/model.js');
    await Promise.all([
      Rider.deleteMany({}),
      Pilot.deleteMany({}),
      OtpChallenge.deleteMany({}),
      OtpPhoneLimit.deleteMany({}),
      OtpSmsDailyCounter.deleteMany({}),
      RefreshToken.deleteMany({}),
      ConfigSingleton.deleteMany({}),
      City.deleteMany({}),
      ServiceType.deleteMany({}),
      AdminAuditLog.deleteMany({}),
      Ride.deleteMany({}),
      RideQuote.deleteMany({}),
      LedgerEntry.deleteMany({}),
      PilotWallet.deleteMany({}),
      PayoutRequest.deleteMany({}),
      CommissionRule.deleteMany({}),
      FareRule.deleteMany({}),
      (async () => {
        const { AnalyticsEvent } = await import('../src/modules/analytics/model.js');
        const { Report } = await import('../src/modules/reports/model.js');
        const { SosAlert } = await import('../src/modules/sos/model.js');
        const { AppNotification } = await import('../src/modules/push/inbox.js');
        const { NudgeRule } = await import('../src/modules/nudges/model.js');
        const { NotificationSendLog, NotificationCampaign } = await import('../src/modules/push/model.js');
        const { RideSearchSession } = await import('../src/modules/nudges/model.js');
        const { Zone } = await import('../src/modules/app/model.js');
        const { OutOfAreaDemand } = await import('../src/modules/zones/model.js');
        const { Landmark } = await import('../src/modules/places/model.js');
        const { Coupon, CouponRedemption } = await import('../src/modules/coupons/model.js');
        const { AdCampaign } = await import('../src/modules/ads/model.js');
        const { SupportTicket } = await import('../src/modules/support/model.js');
        const { PhoneHistory } = await import('../src/modules/auth/phoneHistory.js');
        await Promise.all([
          PhoneHistory.deleteMany({}),
          Coupon.deleteMany({}),
          AdCampaign.deleteMany({}),
          SupportTicket.deleteMany({}),
          CouponRedemption.deleteMany({}),
          Zone.deleteMany({}),
          OutOfAreaDemand.deleteMany({}),
          Landmark.deleteMany({}),
          AnalyticsEvent.deleteMany({}),
          Report.deleteMany({}),
          SosAlert.deleteMany({}),
          AppNotification.deleteMany({}),
          NudgeRule.deleteMany({}),
          NotificationSendLog.deleteMany({}),
          NotificationCampaign.deleteMany({}),
          RideSearchSession.deleteMany({}),
        ]);
      })(),
    ]);
    await seedMinimal();
  });

  afterAll(async () => {
    await app.close();
    await disconnectDb();
    await mongo.stop();
    resetEnvCache();
  });
}
