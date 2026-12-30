import { Schema, model, type InferSchemaType, Types } from 'mongoose';

const configSingletonSchema = new Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      enum: [
        'app_config_customer',
        'app_config_pilot',
        'app_update',
        'home_promo',
        'matching',
        'dispatch',
        'surge',
        'pilot_quality',
        'support',
        'maintenance',
        'maps',
        'zones',
      ],
    },
    version: { type: Number, default: 1 },
    value: { type: Schema.Types.Mixed, required: true },
  },
  { timestamps: true },
);

const citySchema = new Schema(
  {
    name: { type: String, required: true },
    slug: { type: String, required: true, unique: true },
    timezone: { type: String, default: 'Asia/Kolkata' },
    enabled: { type: Boolean, default: true },
    center: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], required: true }, // [lng, lat]
    },
    services: [{ type: String }],
    /** Prila Shakthi (women-only rides) is offered in this city. Off until enough verified female pilots are onboarded. */
    shakthiEnabled: { type: Boolean, default: false },
    /** Bumped on every save: the admin sends the version it loaded, and a stale save gets a 409. */
    version: { type: Number, default: 1 },
    /** Night / rush-hour times and the overall price cap (rides/pricing.ts → cityPricingSchema). */
    pricing: { type: Schema.Types.Mixed },
  },
  { timestamps: true },
);

citySchema.index({ center: '2dsphere' });

const zoneSchema = new Schema(
  {
    cityId: { type: Schema.Types.ObjectId, ref: 'City', required: true, index: true },
    name: { type: String, required: true },
    enabled: { type: Boolean, default: true },
    /** service = rides allowed inside; blocked = pickups not allowed (overrides service). */
    type: { type: String, enum: ['service', 'blocked'], default: 'service', index: true },
    /** Services this zone applies to. Empty = all services. */
    services: [{ type: String, enum: ['bike', 'auto', 'parcel', 'logistics'] }],
    /** Ops label, e.g. Warangal / Hanamkonda / Kazipet. */
    district: { type: String, default: '' },
    version: { type: Number, default: 1 },
    areaKm2: { type: Number },
    polygon: {
      type: { type: String, enum: ['Polygon'], required: true },
      coordinates: { type: [[[Number]]], required: true },
    },
  },
  { timestamps: true },
);

zoneSchema.index({ polygon: '2dsphere' });

const serviceSchema = new Schema(
  {
    type: { type: String, enum: ['bike', 'auto', 'parcel', 'logistics'], required: true, unique: true },
    name: { type: String, required: true },
    iconUrl: { type: String, default: '' },
    order: { type: Number, default: 0 },
    enabled: { type: Boolean, default: true },
    capacity: { type: Number, default: 1 },
    maxWeightKg: { type: Number },
    minWeightKg: { type: Number },
  },
  { timestamps: true },
);

const fareRuleSchema = new Schema(
  {
    cityId: { type: Schema.Types.ObjectId, ref: 'City', required: true },
    serviceType: { type: String, enum: ['bike', 'auto', 'parcel', 'logistics'], required: true },
    version: { type: Number, default: 1 },
    baseFarePaise: { type: Number, required: true },
    perKmPaise: { type: Number, required: true },
    perMinutePaise: { type: Number, required: true },
    minimumFarePaise: { type: Number, required: true },
    nightMultiplier: { type: Number, default: 1 },
    surgeMultiplier: { type: Number, default: 1 },
    /** Paid pickup waiting: rate per minute after the free grace, capped by maxWaitingPaise. */
    waitingPerMinutePaise: { type: Number, default: 100 },
    /** Free waiting at pickup (seconds) before the waiting charge starts. */
    freeWaitSeconds: { type: Number, default: 180 },
    /** Cap on the waiting charge per ride (paise). */
    maxWaitingPaise: { type: Number, default: 3000 },
    cancellationFeePaise: { type: Number, default: 0 },
    platformFeePaise: { type: Number, default: 0 },
  },
  { timestamps: true },
);

fareRuleSchema.index({ cityId: 1, serviceType: 1 }, { unique: true });

const commissionRuleSchema = new Schema(
  {
    cityId: { type: Schema.Types.ObjectId, ref: 'City', required: true },
    serviceType: { type: String, enum: ['bike', 'auto', 'parcel', 'logistics', 'all'], default: 'all' },
    mode: { type: String, enum: ['percentage', 'fixed', 'subscription'], required: true },
    /** percentage: basis points (e.g. 1500 = 15%); fixed/subscription: paise */
    value: { type: Number, required: true },
    subscriptionPeriod: { type: String, enum: ['day', 'week', 'month'], required: false },
    enabled: { type: Boolean, default: true },
    version: { type: Number, default: 1 },
  },
  { timestamps: true },
);

commissionRuleSchema.index({ cityId: 1, serviceType: 1, mode: 1 });

const auditSchema = new Schema(
  {
    actor: { type: String, required: true },
    action: { type: String, required: true },
    key: { type: String },
    before: { type: Schema.Types.Mixed },
    after: { type: Schema.Types.Mixed },
    meta: { type: Schema.Types.Mixed },
  },
  { timestamps: true },
);

/** Audit page: newest first. No TTL on purpose: the audit trail is kept. */
auditSchema.index({ createdAt: -1 });

export type ConfigSingletonDoc = InferSchemaType<typeof configSingletonSchema> & { _id: Types.ObjectId };

export const ConfigSingleton = model('ConfigSingleton', configSingletonSchema);
export const City = model('City', citySchema);
export const Zone = model('Zone', zoneSchema);
export const ServiceType = model('ServiceType', serviceSchema);
export const FareRule = model('FareRule', fareRuleSchema);
export const CommissionRule = model('CommissionRule', commissionRuleSchema);
export const AdminAuditLog = model('AdminAuditLog', auditSchema);
