import { Types, type QueryFilter as FilterQuery } from 'mongoose';
import sharp, { type Metadata, type OutputInfo } from 'sharp';
import { AppError } from '../../lib/errors.js';
import { writeAudit } from '../app/service.js';
import { AdCampaign, SLOT_ASPECT, type AdSlot } from './model.js';
import { normaliseCta } from './schemas.js';
import { storeAdImage } from './storage.js';

const TOLERANCE = 0.03;
const MAX_WIDTH = 1280;
const MAX_BYTES = 250 * 1024;
const RECOMMENDED: Record<'16:5' | '16:9', { w: number; h: number; ratio: number }> = {
  '16:5': { w: 1280, h: 400, ratio: 16 / 5 },
  '16:9': { w: 1280, h: 720, ratio: 16 / 9 },
};

/** Validates ratio, downsizes to <=1280px wide, encodes WebP (<=250 KB), stores, returns the hosted URL. */
export async function processAndStoreCreative(input: Buffer, slot: AdSlot, origin: string) {
  let meta: Metadata;
  try {
    meta = await sharp(input).metadata();
  } catch {
    throw new AppError('INVALID_IMAGE', 'File is not a readable image (PNG, JPG or WEBP only)', 400);
  }
  if (!meta.width || !meta.height || !['jpeg', 'png', 'webp'].includes(meta.format ?? '')) {
    throw new AppError('INVALID_IMAGE', 'Unsupported image (PNG, JPG or WEBP only)', 400);
  }
  const aspectRatio = SLOT_ASPECT[slot];
  const rec = RECOMMENDED[aspectRatio];
  const actual = meta.width / meta.height;
  if (Math.abs(actual - rec.ratio) / rec.ratio > TOLERANCE) {
    throw new AppError(
      'ASPECT_RATIO_MISMATCH',
      `${slot} creatives must be ${aspectRatio} (width/height ≈ ${rec.ratio.toFixed(2)}, ±3%), recommended ${rec.w}×${rec.h}px. ` +
        `Your image is ${meta.width}×${meta.height}px (${actual.toFixed(2)}).`,
      400,
      { required: aspectRatio, recommended: `${rec.w}x${rec.h}`, width: meta.width, height: meta.height },
    );
  }
  let out: { data: Buffer; info: OutputInfo } | null = null;
  for (const quality of [80, 70, 60, 50]) {
    out = await sharp(input)
      .rotate()
      .resize({ width: MAX_WIDTH, withoutEnlargement: true })
      .webp({ quality })
      .toBuffer({ resolveWithObject: true });
    if (out.data.length <= MAX_BYTES) break;
  }
  const imageUrl = await storeAdImage(out!.data, origin);
  return { imageUrl, aspectRatio, width: out!.info.width, height: out!.info.height };
}

/** Home-promo image: any ratio, downsized to <=1280px wide, WebP (<=250 KB). Returns the hosted URL. */
export async function processAndStorePromoImage(input: Buffer, origin: string) {
  let meta: Metadata;
  try {
    meta = await sharp(input).metadata();
  } catch {
    throw new AppError('INVALID_IMAGE', 'File is not a readable image (PNG, JPG or WEBP only)', 400);
  }
  if (!meta.width || !meta.height || !['jpeg', 'png', 'webp'].includes(meta.format ?? '')) {
    throw new AppError('INVALID_IMAGE', 'Unsupported image (PNG, JPG or WEBP only)', 400);
  }
  let out: { data: Buffer; info: OutputInfo } | null = null;
  for (const quality of [80, 70, 60, 50]) {
    out = await sharp(input)
      .rotate()
      .resize({ width: MAX_WIDTH, withoutEnlargement: true })
      .webp({ quality })
      .toBuffer({ resolveWithObject: true });
    if (out.data.length <= MAX_BYTES) break;
  }
  const imageUrl = await storeAdImage(out!.data, origin, 'promos');
  return { imageUrl, width: out!.info.width, height: out!.info.height };
}

/* ───────────── Admin CRUD ───────────── */

export function serialize(d: object) {
  const o = ('toObject' in d && typeof d.toObject === 'function' ? d.toObject() : d) as Record<string, unknown> & { _id: unknown };
  const { _id, __v, ...rest } = o;
  return { id: String(_id), ...rest };
}

function checkCta(type: Parameters<typeof normaliseCta>[0], value: string | null) {
  try {
    return normaliseCta(type, value);
  } catch (m) {
    throw new AppError('VALIDATION_ERROR', String(m), 400);
  }
}

function checkWindow(startAt: Date | null | undefined, endAt: Date | null | undefined) {
  if (startAt && endAt && endAt <= startAt) {
    throw new AppError('VALIDATION_ERROR', 'End date must be after start date', 400);
  }
}

export async function adminList(q: { slot?: AdSlot; status?: 'active' | 'inactive' | 'scheduled' | 'expired' }) {
  const now = new Date();
  const f: FilterQuery<Record<string, any>> = {};
  if (q.slot) f.slot = q.slot;
  if (q.status === 'inactive') f.isActive = false;
  if (q.status === 'scheduled') Object.assign(f, { isActive: true, startAt: { $gt: now } });
  if (q.status === 'expired') Object.assign(f, { endAt: { $lt: now } });
  if (q.status === 'active') Object.assign(f, liveFilter(now));
  const rows = await AdCampaign.find(f).sort({ priority: -1, createdAt: -1 }).lean();
  return rows.map(serialize);
}

export async function adminCreate(actor: string, body: Record<string, any>) {
  checkWindow(body.startAt, body.endAt);
  const doc = await AdCampaign.create({
    ...body,
    aspectRatio: SLOT_ASPECT[body.slot as AdSlot],
    ctaValue: checkCta(body.ctaType, body.ctaValue),
  });
  await writeAudit(actor, 'ad.create', { id: String(doc._id), title: doc.title, slot: doc.slot });
  return serialize(doc);
}

export async function adminUpdate(actor: string, id: string, patch: Record<string, any>) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'Ad not found', 404);
  const cur = await AdCampaign.findById(id);
  if (!cur) throw new AppError('NOT_FOUND', 'Ad not found', 404);
  const next = { ...cur.toObject(), ...patch };
  checkWindow(next.startAt, next.endAt);
  const set: Record<string, unknown> = { ...patch };
  if (patch.slot) set.aspectRatio = SLOT_ASPECT[patch.slot as AdSlot];
  if ('ctaType' in patch || 'ctaValue' in patch) set.ctaValue = checkCta(next.ctaType, next.ctaValue ?? null);
  cur.set(set);
  await cur.save();
  await writeAudit(actor, 'ad.update', { id, changed: Object.keys(patch) });
  return serialize(cur);
}

export async function adminDelete(actor: string, id: string) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'Ad not found', 404);
  const doc = await AdCampaign.findByIdAndDelete(id);
  if (!doc) throw new AppError('NOT_FOUND', 'Ad not found', 404);
  await writeAudit(actor, 'ad.delete', { id, title: doc.title });
  return { id, deleted: true };
}

/* ───────────── Customer ───────────── */

function liveFilter(now: Date): FilterQuery<Record<string, any>> {
  return {
    isActive: true,
    $and: [
      { $or: [{ startAt: null }, { startAt: { $lte: now } }] },
      { $or: [{ endAt: null }, { endAt: { $gte: now } }] },
    ],
  };
}

export async function listActive(q: { slot: AdSlot; district?: string; lang: 'en' | 'te' }) {
  const now = new Date();
  const district = q.district?.trim().toLowerCase();
  const filter: FilterQuery<Record<string, any>> = {
    ...liveFilter(now),
    slot: q.slot,
    targetDistricts: district ? { $in: [district] } : { $size: 0 },
  };
  // Empty targetDistricts = all districts: match either an empty list or one containing the district.
  if (district) {
    filter.$and = [...(filter.$and as object[]), { $or: [{ targetDistricts: { $size: 0 } }, { targetDistricts: district }] }];
    delete filter.targetDistricts;
  }
  const rows = await AdCampaign.find(filter)
    .sort({ priority: -1, createdAt: -1 })
    .lean();
  return rows.map((r) => ({
    id: String(r._id),
    title: r.title,
    advertiserName: r.advertiserName,
    slot: r.slot,
    aspectRatio: r.aspectRatio,
    imageUrl: q.lang === 'te' && r.imageUrlTe ? r.imageUrlTe : r.imageUrlEn,
    ctaType: r.ctaType,
    ctaValue: r.ctaValue,
    priority: r.priority,
  }));
}

export async function track(id: string, field: 'impressionsCount' | 'clicksCount') {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'Ad not found', 404);
  const r = await AdCampaign.updateOne({ _id: id }, { $inc: { [field]: 1 } });
  if (!r.matchedCount) throw new AppError('NOT_FOUND', 'Ad not found', 404);
  return { id, tracked: true };
}
