import { Schema, model } from 'mongoose';

export const SERVICE_KEYS = ['bike', 'auto', 'parcel', 'logistics'] as const;
export type ServiceKey = (typeof SERVICE_KEYS)[number];

export const DEFAULT_COMING_SOON_MESSAGE = 'Launching soon in your area!';

const serviceConfigSchema = new Schema(
  {
    serviceKey: { type: String, enum: SERVICE_KEYS, required: true, unique: true },
    displayName: { type: String, required: true },
    isVisible: { type: Boolean, default: true },
    isComingSoon: { type: Boolean, default: false },
    sortOrder: { type: Number, min: 1, max: 4, required: true },
    comingSoonMessage: { type: String, default: DEFAULT_COMING_SOON_MESSAGE },
  },
  { timestamps: { createdAt: true, updatedAt: true } },
);

serviceConfigSchema.index({ sortOrder: 1 });

export const ServiceConfig = model('ServiceConfig', serviceConfigSchema, 'service_configs');

export const SERVICE_DEFAULTS: ReadonlyArray<{
  serviceKey: ServiceKey;
  displayName: string;
  sortOrder: number;
}> = [
  { serviceKey: 'bike', displayName: 'Bike Ride', sortOrder: 1 },
  { serviceKey: 'auto', displayName: 'Auto Ride', sortOrder: 2 },
  { serviceKey: 'parcel', displayName: 'Parcel', sortOrder: 3 },
  { serviceKey: 'logistics', displayName: 'Logistics', sortOrder: 4 },
];
