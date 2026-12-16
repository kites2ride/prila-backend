import { z } from 'zod';
import { AD_CTA_TYPES, AD_SLOTS } from './model.js';

export const slotSchema = z.enum(AD_SLOTS);

const urlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine((v) => {
    try {
      const u = new URL(v);
      return u.protocol === 'https:' || u.protocol === 'http:';
    } catch {
      return false;
    }
  }, 'Must be a hosted http(s) URL');

const districtsSchema = z
  .array(z.string().trim().min(1).max(64))
  .max(100)
  .transform((a) => [...new Set(a.map((d) => d.toLowerCase()))]);

const dateOrNull = z.union([z.coerce.date(), z.null()]);

export const adBodySchema = z.object({
  title: z.string().trim().min(1).max(120),
  advertiserName: z.string().trim().min(1).max(120),
  slot: slotSchema,
  imageUrlEn: urlSchema,
  imageUrlTe: urlSchema.nullish().transform((v) => v ?? null),
  ctaType: z.enum(AD_CTA_TYPES).default('NONE'),
  ctaValue: z.string().trim().max(2048).nullish().transform((v) => v || null),
  targetDistricts: districtsSchema.default([]),
  priority: z.number().int().min(0).max(1000).default(1),
  isActive: z.boolean().default(true),
  startAt: dateOrNull.default(null),
  endAt: dateOrNull.default(null),
});

export const adPatchSchema = adBodySchema
  .partial()
  .strict()
  .refine((o) => Object.keys(o).length > 0, 'Nothing to update');

export const adListQuerySchema = z.object({
  slot: slotSchema.optional(),
  /** active = live right now; inactive = switched off; scheduled = starts later; expired = ended */
  status: z.enum(['active', 'inactive', 'scheduled', 'expired']).optional(),
});

export const activeAdsQuerySchema = z.object({
  slot: slotSchema,
  district: z.string().trim().max(64).optional(),
  lang: z.enum(['en', 'te']).default('en'),
});

export const uploadSlotSchema = slotSchema;

/** Validates + normalises ctaType/ctaValue. Throws a message string on failure. */
export function normaliseCta(type: (typeof AD_CTA_TYPES)[number], raw: string | null): string | null {
  const v = raw?.trim() || null;
  switch (type) {
    case 'NONE':
      return null;
    case 'IN_APP':
      if (!v || !/^\/[A-Za-z0-9/_\-?=&.%]*$/.test(v)) throw 'IN_APP ctaValue must be an app route like /coupons';
      return v;
    case 'CALL': {
      const digits = v?.replace(/^tel:/i, '').replace(/[\s-]/g, '');
      if (!digits || !/^\+?\d{6,15}$/.test(digits)) throw 'CALL ctaValue must be a phone number (tel:+91...)';
      return `tel:${digits}`;
    }
    case 'WHATSAPP': {
      if (v && /^https:\/\/(wa\.me|api\.whatsapp\.com)\//i.test(v)) return v;
      const digits = v?.replace(/[\s-]/g, '').replace(/^\+/, '');
      if (!digits || !/^\d{8,15}$/.test(digits)) throw 'WHATSAPP ctaValue must be a phone number or a wa.me link';
      return digits;
    }
    case 'WEB_URL':
      if (!v || !/^https:\/\/[^\s]+$/i.test(v)) throw 'WEB_URL ctaValue must be an https:// URL';
      try {
        new URL(v);
      } catch {
        throw 'WEB_URL ctaValue must be a valid https:// URL';
      }
      return v;
  }
}
