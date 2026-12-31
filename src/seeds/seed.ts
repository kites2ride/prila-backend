import { ensureDefaultFareRules } from '../modules/rides/fareDefaults.js';
import { loadEnv } from '../config/env.js';
import { connectDb, disconnectDb } from '../lib/db.js';
import {
  City,
  CommissionRule,
  ConfigSingleton,
  ServiceType,
  Zone,
} from '../modules/app/model.js';
import { CouponRule } from '../modules/coupons/model.js';
import {
  defaultAppUpdate,
  defaultCustomerConfig,
  defaultDispatch,
  defaultMaps,
  defaultZones,
  defaultHomePromo,
  defaultMaintenance,
  defaultMatching,
  defaultPilotConfig,
  defaultSupport,
  defaultSurge,
  defaultPilotQuality,
} from './defaults.js';
import { IncentiveRule } from '../modules/ledger/model.js';
import { ensureDefaultCoupons } from '../modules/coupons/service.js';
import { ensureDefaultNudgeRules } from '../modules/nudges/defaults.js';

async function seed() {
  loadEnv();
  await connectDb();

  const city = await City.findOneAndUpdate(
    { slug: 'warangal' },
    {
      // Only on first insert: re-running the seed must never overwrite what ops changed in the admin panel.
      $setOnInsert: {
        name: 'Warangal',
        slug: 'warangal',
        timezone: 'Asia/Kolkata',
        enabled: true,
        center: { type: 'Point', coordinates: [79.5941, 17.9689] },
        services: ['bike', 'auto', 'parcel', 'logistics'],
      },
    },
    { upsert: true, new: true },
  );

  // Rough bounding box around Warangal center for v1 zone
  const lng = 79.5941;
  const lat = 17.9689;
  const d = 0.15;
  await Zone.findOneAndUpdate(
    { cityId: city._id, name: 'Warangal Core' },
    {
      $setOnInsert: {
        cityId: city._id,
        name: 'Warangal Core',
        enabled: true,
        polygon: {
          type: 'Polygon',
          coordinates: [
            [
              [lng - d, lat - d],
              [lng + d, lat - d],
              [lng + d, lat + d],
              [lng - d, lat + d],
              [lng - d, lat - d],
            ],
          ],
        },
      },
    },
    { upsert: true, new: true },
  );

  const services = [
    { type: 'bike', name: 'Bike Ride', order: 1, capacity: 1 },
    { type: 'auto', name: 'Auto Ride', order: 2, capacity: 3 },
    { type: 'parcel', name: 'Parcel', order: 3, capacity: 1, maxWeightKg: 5, minWeightKg: 0 },
    { type: 'logistics', name: 'Logistics', order: 4, capacity: 1, minWeightKg: 5.001 },
  ] as const;

  for (const s of services) {
    await ServiceType.findOneAndUpdate({ type: s.type }, { $setOnInsert: { ...s, enabled: true, iconUrl: '' } }, { upsert: true });
  }

  await ensureDefaultFareRules(city._id);

  await CommissionRule.findOneAndUpdate(
    { cityId: city._id, serviceType: 'all', mode: 'percentage' },
    {
      $setOnInsert: {
        cityId: city._id,
        serviceType: 'all',
        mode: 'percentage',
        value: 1500, // 15%
        enabled: true,
        version: 1,
      },
    },
    { upsert: true },
  );

  const configs = [
    { key: 'app_config_customer' as const, value: defaultCustomerConfig },
    { key: 'app_config_pilot' as const, value: defaultPilotConfig },
    { key: 'app_update' as const, value: defaultAppUpdate },
    { key: 'home_promo' as const, value: defaultHomePromo },
    { key: 'matching' as const, value: defaultMatching },
    { key: 'dispatch' as const, value: defaultDispatch },
    { key: 'surge' as const, value: defaultSurge },
    { key: 'pilot_quality' as const, value: defaultPilotQuality },
    { key: 'support' as const, value: defaultSupport },
    { key: 'maintenance' as const, value: defaultMaintenance },
    { key: 'maps' as const, value: defaultMaps },
    { key: 'zones' as const, value: defaultZones },
  ];

  for (const c of configs) {
    await ConfigSingleton.findOneAndUpdate(
      { key: c.key },
      { $setOnInsert: { key: c.key, version: 1, value: c.value } },
      { upsert: true },
    );
  }

  // Growth coupons — disabled until flags on
  const coupons = [
    {
      code: 'FIRST100',
      title: 'First ride ₹100 off',
      kind: 'first_ride' as const,
      enabled: false,
      discountMode: 'fixed' as const,
      discountValue: 10000,
      maxDiscountPaise: 10000,
      minFarePaise: 3000,
      perUserLimit: 1,
    },
    {
      code: 'RIDE5',
      title: '5th ride reward ₹50 off',
      kind: 'ride_milestone' as const,
      enabled: false,
      discountMode: 'fixed' as const,
      discountValue: 5000,
      milestoneRideCount: 5,
      perUserLimit: 1,
    },
    {
      code: 'STUDENT1',
      title: 'Student first ride 50% off',
      kind: 'student_first' as const,
      enabled: false,
      discountMode: 'percentage' as const,
      discountValue: 5000,
      maxDiscountPaise: 15000,
      perUserLimit: 1,
    },
  ];
  for (const c of coupons) {
    await CouponRule.findOneAndUpdate({ code: c.code }, { $setOnInsert: c }, { upsert: true });
  }

  await IncentiveRule.findOneAndUpdate(
    { code: 'DAY10' },
    {
      $setOnInsert: {
        code: 'DAY10',
        title: 'Complete 10 trips today',
        enabled: false,
        amountPaise: 5000,
        trigger: 'trips_per_day',
        threshold: 10,
      },
    },
    { upsert: true },
  );

  await ensureDefaultNudgeRules();

  await ensureDefaultCoupons();

  console.log('Seed complete: city=warangal, services, configs, coupons, incentives, nudges');
  await disconnectDb();
}

seed().catch(async (err) => {
  console.error(err);
  await disconnectDb().catch(() => undefined);
  process.exit(1);
});
