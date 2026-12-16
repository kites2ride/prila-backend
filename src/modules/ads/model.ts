import { Schema, model } from 'mongoose';

export const AD_SLOTS = ['BOOKING_SEARCHING', 'ACTIVE_RIDE', 'HOME_BANNER', 'POST_RIDE'] as const;
export type AdSlot = (typeof AD_SLOTS)[number];
export const AD_CTA_TYPES = ['NONE', 'IN_APP', 'WHATSAPP', 'CALL', 'WEB_URL'] as const;
export type AdCtaType = (typeof AD_CTA_TYPES)[number];

/** Required creative aspect ratio per slot. */
export const SLOT_ASPECT: Record<AdSlot, '16:5' | '16:9'> = {
  BOOKING_SEARCHING: '16:5',
  ACTIVE_RIDE: '16:5',
  HOME_BANNER: '16:9',
  POST_RIDE: '16:9',
};

const adCampaignSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    advertiserName: { type: String, required: true, trim: true },
    slot: { type: String, enum: AD_SLOTS, required: true },
    aspectRatio: { type: String, enum: ['16:5', '16:9'], required: true },
    /** Hosted URL only: never raw binary / Base64. */
    imageUrlEn: { type: String, required: true },
    imageUrlTe: { type: String, default: null },
    ctaType: { type: String, enum: AD_CTA_TYPES, default: 'NONE' },
    ctaValue: { type: String, default: null },
    /** Lower-cased district names. Empty = every district. */
    targetDistricts: { type: [String], default: [] },
    priority: { type: Number, default: 1 },
    isActive: { type: Boolean, default: true },
    startAt: { type: Date, default: null },
    endAt: { type: Date, default: null },
    impressionsCount: { type: Number, default: 0 },
    clicksCount: { type: Number, default: 0 },
  },
  { timestamps: true },
);

adCampaignSchema.index({ slot: 1, isActive: 1, priority: -1, createdAt: -1 });

export const AdCampaign = model('AdCampaign', adCampaignSchema);
