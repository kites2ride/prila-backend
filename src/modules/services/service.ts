import { AppError } from '../../lib/errors.js';
import { ServiceType } from '../app/model.js';
import { configCache } from '../../lib/cache.js';
import { AdminAuditLog } from '../app/model.js';
import {
  DEFAULT_COMING_SOON_MESSAGE,
  SERVICE_DEFAULTS,
  ServiceConfig,
  type ServiceKey,
} from './model.js';

const CACHE_KEY = 'service_configs';

export type ServiceConfigView = {
  serviceKey: ServiceKey;
  displayName: string;
  isVisible: boolean;
  isComingSoon: boolean;
  comingSoonMessage: string;
  sortOrder: number;
  updatedAt?: Date;
};

type Lean = {
  serviceKey: ServiceKey;
  displayName: string;
  isVisible?: boolean;
  isComingSoon?: boolean;
  comingSoonMessage?: string;
  sortOrder: number;
  updatedAt?: Date;
};

function view(d: Lean): ServiceConfigView {
  return {
    serviceKey: d.serviceKey,
    displayName: d.displayName,
    isVisible: d.isVisible ?? true,
    // Hidden overrides coming soon.
    isComingSoon: (d.isVisible ?? true) ? (d.isComingSoon ?? false) : false,
    comingSoonMessage: d.comingSoonMessage || DEFAULT_COMING_SOON_MESSAGE,
    sortOrder: d.sortOrder,
    updatedAt: d.updatedAt,
  };
}

/** Insert any missing service rows (idempotent). Called on startup and lazily on first read. */
export async function seedServiceConfigs(): Promise<void> {
  if ((await ServiceConfig.estimatedDocumentCount()) >= SERVICE_DEFAULTS.length) return;
  await ServiceConfig.bulkWrite(
    SERVICE_DEFAULTS.map((s) => ({
      updateOne: {
        filter: { serviceKey: s.serviceKey },
        update: {
          $setOnInsert: {
            ...s,
            isVisible: true,
            isComingSoon: false,
            comingSoonMessage: DEFAULT_COMING_SOON_MESSAGE,
          },
        },
        upsert: true,
      },
    })),
  );
}

export async function listServices(): Promise<ServiceConfigView[]> {
  const cached = configCache.get<ServiceConfigView[]>(CACHE_KEY);
  if (cached) return cached;
  let docs = await ServiceConfig.find().sort({ sortOrder: 1 }).lean();
  if (docs.length < SERVICE_DEFAULTS.length) {
    await seedServiceConfigs();
    docs = await ServiceConfig.find().sort({ sortOrder: 1 }).lean();
  }
  const out = docs.map((d) => view(d as unknown as Lean));
  configCache.set(CACHE_KEY, out, 5_000);
  return out;
}

export async function updateService(
  actor: string,
  serviceKey: ServiceKey,
  patch: { isVisible?: boolean; isComingSoon?: boolean; comingSoonMessage?: string },
): Promise<ServiceConfigView[]> {
  await seedServiceConfigs();
  const before = await ServiceConfig.findOne({ serviceKey }).lean();
  if (!before) throw new AppError('NOT_FOUND', 'Service not found', 404);

  const set: Record<string, unknown> = {};
  if (patch.isVisible !== undefined) set.isVisible = patch.isVisible;
  if (patch.isComingSoon !== undefined) set.isComingSoon = patch.isComingSoon;
  if (patch.comingSoonMessage !== undefined) set.comingSoonMessage = patch.comingSoonMessage;
  // Hidden overrides coming soon: hiding a service clears its coming-soon flag.
  if (patch.isVisible === false) set.isComingSoon = false;
  // Coming soon only makes sense for a visible service.
  if (patch.isComingSoon === true && patch.isVisible === undefined && before.isVisible === false) {
    throw new AppError('SERVICE_HIDDEN', 'Show the service in the app before marking it Coming Soon', 409);
  }

  const after = await ServiceConfig.findOneAndUpdate({ serviceKey }, { $set: set }, { new: true }).lean();
  configCache.invalidate(CACHE_KEY);
  await AdminAuditLog.create({
    actor,
    action: 'service.update',
    key: serviceKey,
    before: view(before as unknown as Lean),
    after: view(after as unknown as Lean),
  });
  return listServices();
}

export async function enableAllServices(actor: string): Promise<ServiceConfigView[]> {
  await seedServiceConfigs();
  const before = await listServices();
  await ServiceConfig.updateMany({}, { $set: { isVisible: true, isComingSoon: false } });
  configCache.invalidate(CACHE_KEY);
  await AdminAuditLog.create({ actor, action: 'service.enable_all', before, meta: {} });
  return listServices();
}

/**
 * Server-side booking guard. Fails open when no config row exists (config must never block
 * riders by accident), but rejects hidden / coming-soon services with 403.
 */
export async function assertServiceBookable(serviceKey: string): Promise<void> {
  // "Services" switch on Services & fares: an explicitly disabled service cannot be priced or booked.
  const switchRow = await ServiceType.findOne({ type: serviceKey as 'bike' | 'auto' | 'parcel' | 'logistics' }).select('enabled').lean();
  if (switchRow && switchRow.enabled === false) {
    throw new AppError('SERVICE_UNAVAILABLE', 'This service is currently unavailable.', 403);
  }
  const all = await listServices();
  const cfg = all.find((s) => s.serviceKey === serviceKey);
  if (!cfg) return;
  if (!cfg.isVisible) {
    throw new AppError('SERVICE_UNAVAILABLE', 'This service is currently unavailable.', 403);
  }
  if (cfg.isComingSoon) {
    throw new AppError(
      'SERVICE_COMING_SOON',
      cfg.comingSoonMessage || 'This service is coming soon.',
      403,
    );
  }
}
