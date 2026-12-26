import { env } from '../../config/env.js';
import { AdminAuditLog } from '../app/model.js';
import { SupportConfig } from './model.js';
import { normalizeIndianNumber } from './schemas.js';

const ID = 'default';
const DEFAULT_EMERGENCY = '112';

type SupportDoc = {
  _id: string;
  pilotSupportPhone: string;
  pilotSupportWhatsApp: string;
  customerSupportPhone: string;
  customerSupportWhatsApp: string;
  customerSupportEmail?: string;
  emergencyNumber?: string;
  sosNotifyPhone?: string;
  supportHoursEn: string;
  supportHoursTe: string;
  updatedByAdminId: string | null;
  updatedAt?: Date;
};

function serialize(d: SupportDoc) {
  return {
    id: d._id,
    pilotSupportPhone: d.pilotSupportPhone,
    pilotSupportWhatsApp: d.pilotSupportWhatsApp,
    customerSupportPhone: d.customerSupportPhone,
    customerSupportWhatsApp: d.customerSupportWhatsApp,
    customerSupportEmail: emailOf(d),
    emergencyNumber: d.emergencyNumber || DEFAULT_EMERGENCY,
    sosNotifyPhone: d.sosNotifyPhone ?? '',
    supportHoursEn: d.supportHoursEn,
    supportHoursTe: d.supportHoursTe,
    updatedByAdminId: d.updatedByAdminId ?? null,
    updatedAt: d.updatedAt ?? null,
  };
}

function emailOf(d: Pick<SupportDoc, 'customerSupportEmail'>): string {
  return d.customerSupportEmail || env().SUPPORT_EMAIL;
}

/** Customer support email for account-restore requests (configured value, else SUPPORT_EMAIL). */
export async function getCustomerSupportEmail(): Promise<string> {
  return emailOf(await getOrSeed());
}

/** Returns the singleton, creating it from SUPPORT_PHONE / SUPPORT_WHATSAPP on first use (race-safe upsert). */
async function getOrSeed(): Promise<SupportDoc> {
  const phone = normalizeIndianNumber(env().SUPPORT_PHONE) ?? '';
  const whatsapp = normalizeIndianNumber(env().SUPPORT_WHATSAPP) ?? '';
  const doc = await SupportConfig.findOneAndUpdate(
    { _id: ID },
    {
      $setOnInsert: {
        pilotSupportPhone: phone,
        pilotSupportWhatsApp: whatsapp,
        customerSupportPhone: phone,
        customerSupportWhatsApp: whatsapp,
      },
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  ).lean();
  return doc as unknown as SupportDoc;
}

export async function getAdminSupportConfig() {
  return serialize(await getOrSeed());
}

export async function getPublicSupportConfig() {
  const d = await getOrSeed();
  return {
    pilotSupportPhone: d.pilotSupportPhone,
    pilotSupportWhatsApp: d.pilotSupportWhatsApp,
    customerSupportPhone: d.customerSupportPhone,
    customerSupportWhatsApp: d.customerSupportWhatsApp,
    supportHoursEn: d.supportHoursEn,
    supportHoursTe: d.supportHoursTe,
    // Flat keys for the customer app's pre-login Help sheet / SOS screen (sosNotifyPhone stays private to Admin).
    supportPhone: d.customerSupportPhone,
    supportWhatsapp: d.customerSupportWhatsApp.replace(/\D/g, ''),
    supportEmail: emailOf(d),
    emergencyNumber: d.emergencyNumber || DEFAULT_EMERGENCY,
  };
}

export async function updateSupportConfig(actor: string, patch: Partial<Omit<SupportDoc, '_id' | 'updatedAt' | 'updatedByAdminId'>>) {
  const before = await getOrSeed();
  const after = (await SupportConfig.findOneAndUpdate(
    { _id: ID },
    { $set: { ...patch, updatedByAdminId: actor } },
    { returnDocument: 'after' },
  ).lean()) as unknown as SupportDoc;
  await AdminAuditLog.create({ actor, action: 'support.update', key: 'support_config', before, after });
  return serialize(after);
}
