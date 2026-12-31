import { Types } from 'mongoose';
import { AppError } from '../../lib/errors.js';
import { AdminAuditLog, City, Zone } from '../app/model.js';
import { getConfigValue } from '../app/service.js';
import { Pilot } from '../auth/model.js';
import { ageFromDob } from '../auth/age.js';
import { assertRealKycFile, signedGetUrl } from '../uploads/service.js';
import { checkReferralCode, commitReferralCode, reevaluatePilotReferral } from '../referrals/service.js';
import { resolveDocs, validateMeta, type DocDef } from './docs.js';

type VehicleType = 'bike' | 'auto' | 'parcel' | 'logistics';

export const MIN_PILOT_AGE = 18;

/** Statuses in which a pilot may still change their application. */
const EDITABLE: Array<'not_started' | 'rejected'> = ['not_started', 'rejected'];

/** Server-driven list of documents per vehicle (admin → App config), resolved against the catalog in docs.ts. */
export async function requiredDocs(vehicleType: string): Promise<DocDef[]> {
  const cfg = (await getConfigValue('app_config_pilot')) as
    | { kycDocumentsByVehicle?: Record<string, Array<{ id: string; label?: string; required?: boolean }>> }
    | undefined;
  return resolveDocs(vehicleType, cfg?.kycDocumentsByVehicle?.[vehicleType]);
}

/** Mongoose gives a Map on documents and a plain object on lean reads. */
function metaObj(m: unknown): Record<string, string> {
  if (!m) return {};
  return m instanceof Map ? Object.fromEntries(m) : { ...(m as Record<string, string>) };
}

function assertObjectId(id: string) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
}

async function notifyPilot(pilotId: string, event: 'KYC_APPROVED' | 'KYC_REJECTED', reason?: string) {
  const { notifyEvent } = await import('../push/notificationService.js');
  await notifyEvent(event, pilotId, { reason });
}

/** Details can be edited only before the first submit or after a rejection (never while under review / once approved). */
function assertEditable(kycStatus: string | null | undefined) {
  if (kycStatus === 'pending') throw new AppError('KYC_PENDING', 'Your documents are already under review', 409);
  if (kycStatus === 'approved') throw new AppError('KYC_APPROVED', 'Your documents are already approved', 409);
}

/* ───────────────────────── pilot side ───────────────────────── */

export type OnboardingProfile = {
  language?: 'en' | 'te';
  citySlug: string;
  vehicleType: VehicleType;
  name: string;
  dob: string;
  gender: 'female' | 'male' | 'other';
  referralCode?: string;
};

/** Saves the sign-up details (language, city, vehicle, name, DOB 18+, gender, referral). Safe to call repeatedly. */
export async function saveProfile(pilotId: string, body: OnboardingProfile) {
  const pilot = await Pilot.findById(pilotId).lean();
  if (!pilot) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  // Gender drives Prila Shakthi matching: once documents are submitted or approved only Admin can change it.
  if (
    (pilot.kycStatus === 'pending' || pilot.kycStatus === 'approved') &&
    body.gender !== (pilot.declaredGender ?? pilot.gender)
  ) {
    throw new AppError('GENDER_LOCKED', 'Gender is locked after you submit your documents. Contact Prila support to change it.', 403);
  }
  assertEditable(pilot.kycStatus);

  // Strict: a bad code rejects the whole save (nothing is written). Re-sending the saved code is a no-op.
  const referral = body.referralCode ? await checkReferralCode('PILOT', pilotId, body.referralCode) : null;

  const city = await City.findOne({ slug: body.citySlug, enabled: true }).select('_id slug services').lean();
  if (!city) throw new AppError('VALIDATION_ERROR', 'We are not in that city yet', 400);
  if (city.services?.length && !city.services.includes(body.vehicleType)) {
    throw new AppError('VALIDATION_ERROR', 'That service is not available in this city yet', 400);
  }
  const dob = new Date(`${body.dob}T00:00:00.000Z`);
  const age = ageFromDob(dob);
  if (age === null || age > 100) throw new AppError('DOB_INVALID', 'Enter a valid date of birth', 400);
  if (age < MIN_PILOT_AGE) throw new AppError('UNDERAGE', `You must be ${MIN_PILOT_AGE} or older to drive with Prila`, 400);

  // A different vehicle needs a different document list: keep the documents both lists share (selfie, DL, ...)
  // and drop the rest, so a pilot who switched bike -> auto is not asked for, or approved on, stale documents.
  const vehicleChanged = !!pilot.vehicleType && pilot.vehicleType !== body.vehicleType;
  const keepIds = vehicleChanged ? (await requiredDocs(body.vehicleType)).map((d) => d.id) : [];

  // One conditional update: it only applies while the application is still editable, so a submit that lands
  // between our check above and this write cannot be changed underneath the reviewer.
  const res = await Pilot.updateOne(
    { _id: pilotId, kycStatus: { $in: EDITABLE } },
    {
      $set: {
        ...(body.language ? { language: body.language } : {}),
        cityId: city._id,
        citySlug: city.slug,
        vehicleType: body.vehicleType,
        name: body.name,
        dob,
        declaredGender: body.gender,
      },
      ...(vehicleChanged
        ? { $pull: { kycDocs: { docId: { $nin: keepIds } }, kycRejectedDocs: { $nin: keepIds } } }
        : {}),
    },
  );
  if (!res.matchedCount) assertEditable((await Pilot.findById(pilotId).select('kycStatus').lean())?.kycStatus);
  if (referral) await commitReferralCode('PILOT', pilotId, referral);
  return status(pilotId);
}

/** Enabled cities the pilot can pick at sign-up. */
export async function openCities() {
  const rows = await City.find({ enabled: true }).sort({ name: 1 }).select('name slug services').lean();
  // A city with no enabled service zone can't serve anyone: don't offer it to new pilots.
  const withZones = new Set(
    (await Zone.distinct('cityId', { enabled: true, type: { $ne: 'blocked' } })).map(String),
  );
  return rows.filter((c) => withZones.has(String(c._id))).map((c) => ({ slug: c.slug, name: c.name, services: c.services ?? [] }));
}

/**
 * Saves ONE document the moment it is uploaded, so a pilot who loses signal or closes the app keeps
 * everything already uploaded. Photos must be this pilot's own files from /uploads/presign.
 */
export async function saveDocument(
  pilotId: string,
  docId: string,
  body: { key: string; backKey?: string; meta?: Record<string, unknown> },
) {
  const pilot = await Pilot.findById(pilotId).lean();
  if (!pilot) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  assertEditable(pilot.kycStatus);
  if (!pilot.vehicleType) throw new AppError('KYC_PROFILE_MISSING', 'Choose your vehicle first', 400);

  const def = (await requiredDocs(pilot.vehicleType)).find((d) => d.id === docId);
  if (!def) throw new AppError('VALIDATION_ERROR', `Unknown document ${docId}`, 400);
  if (def.sides === 2 && !body.backKey) throw new AppError('VALIDATION_ERROR', `${def.label}: upload the back side too`, 400);
  if (def.sides === 1 && body.backKey) throw new AppError('VALIDATION_ERROR', `${def.label}: only one photo is needed`, 400);

  const prefix = `kyc/${pilotId}/`;
  for (const k of [body.key, body.backKey]) {
    if (k && (!k.startsWith(prefix) || k.includes('..'))) {
      throw new AppError('VALIDATION_ERROR', 'Please upload the photo again', 400);
    }
  }
  if (body.backKey && body.backKey === body.key) {
    throw new AppError('VALIDATION_ERROR', 'Front and back must be two different photos', 400);
  }
  const meta = validateMeta(docId, body.meta);

  // After a rejection the pilot fixes ONLY what the admin sent back (or something never uploaded). Documents that
  // were not flagged stay exactly as they are.
  if (pilot.kycStatus === 'rejected') assertResubmittable(pilot, docId, def.label);

  // Last check before writing: the uploaded bytes really are the photo / PDF the key claims (not HTML named .pdf).
  await assertRealKycFiles(body, def);

  // A fresh upload is always `pending` with no rejection reason.
  const doc = { docId, key: body.key, backKey: body.backKey, meta, status: 'pending' as const, uploadedAt: new Date() };
  // Only THIS document is written, and only while the application is still editable. Two uploads at the same
  // moment (front/back of different documents) can no longer overwrite each other, and nothing can change after
  // submit / approval. Re-uploading a document the admin sent back clears just its flag.
  const editable = { _id: pilotId, kycStatus: { $in: EDITABLE } };
  const replaced = await Pilot.updateOne(
    { ...editable, 'kycDocs.docId': docId },
    { $set: { 'kycDocs.$': doc }, $pull: { kycRejectedDocs: docId } },
  );
  if (!replaced.matchedCount) {
    const added = await Pilot.updateOne(
      { ...editable, 'kycDocs.docId': { $ne: docId } },
      { $push: { kycDocs: doc }, $pull: { kycRejectedDocs: docId } },
    );
    if (!added.matchedCount) {
      // Not editable any more (submitted / approved in the meantime) or a parallel save of the same document.
      assertEditable((await Pilot.findById(pilotId).select('kycStatus').lean())?.kycStatus);
      throw new AppError('KYC_CONFLICT', 'Your documents changed. Please try again.', 409);
    }
  }
  if (pilot.kycStatus === 'rejected') await resubmitIfFixed(pilotId);
  return status(pilotId);
}

function assertRealKycFiles(doc: { key: string; backKey?: string | null }, def: DocDef) {
  return Promise.all([
    assertRealKycFile(doc.key, doc.backKey ? `${def.label} (front)` : def.label),
    doc.backKey ? assertRealKycFile(doc.backKey, `${def.label} (back)`) : null,
  ]);
}

/** While `rejected`, only a document the admin flagged (or one never uploaded) may be replaced or removed. */
function assertResubmittable(
  pilot: { kycDocs?: Array<{ docId: string }> | null; kycRejectedDocs?: string[] | null },
  docId: string,
  label: string,
) {
  const uploaded = (pilot.kycDocs ?? []).some((d) => d.docId === docId);
  if (uploaded && !(pilot.kycRejectedDocs ?? []).includes(docId)) {
    throw new AppError('KYC_DOC_LOCKED', `${label} was not rejected. Only the documents we sent back can be changed.`, 409);
  }
}

/**
 * Once the last rejected document is replaced (and nothing required is missing) the application goes straight back
 * to `pending` for review, so the pilot does not have to resubmit by hand. Guarded on `rejected`, so two parallel
 * uploads cannot submit it twice.
 */
async function resubmitIfFixed(pilotId: string) {
  const p = await Pilot.findById(pilotId).lean();
  if (!p || p.kycStatus !== 'rejected' || !p.vehicleType) return;
  if ((p.kycRejectedDocs ?? []).length) return;
  const have = new Set((p.kycDocs ?? []).map((d) => d.docId));
  const defs = await requiredDocs(p.vehicleType);
  if (defs.some((d) => d.required && !have.has(d.id))) return;
  const rcPlate = metaObj((p.kycDocs ?? []).find((d) => d.docId === 'rc')?.meta).vehicleNumber;
  await Pilot.updateOne(
    { _id: pilotId, kycStatus: 'rejected', 'kycRejectedDocs.0': { $exists: false } },
    {
      $set: {
        ...(rcPlate ? { vehicleNumber: rcPlate } : {}),
        kycStatus: 'pending',
        kycSubmittedAt: new Date(),
        kycRejectReason: null,
        kycRejectedDocs: [],
      },
    },
  );
}

export async function removeDocument(pilotId: string, docId: string) {
  const pilot = await Pilot.findById(pilotId).lean();
  if (!pilot) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  assertEditable(pilot.kycStatus);
  if (pilot.kycStatus === 'rejected') assertResubmittable(pilot, docId, docId);
  const res = await Pilot.updateOne(
    { _id: pilotId, kycStatus: { $in: EDITABLE } },
    { $pull: { kycDocs: { docId } } },
  );
  if (!res.matchedCount) assertEditable((await Pilot.findById(pilotId).select('kycStatus').lean())?.kycStatus);
  return status(pilotId);
}

/** Final "Submit for verification": everything required is saved, and the rules were accepted. */
export async function submit(pilotId: string) {
  const pilot = await Pilot.findById(pilotId).lean();
  if (!pilot) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  assertEditable(pilot.kycStatus);

  const missingProfile = !pilot.name || !pilot.dob || !pilot.declaredGender || !pilot.vehicleType || !pilot.cityId;
  if (missingProfile) throw new AppError('KYC_PROFILE_MISSING', 'Complete your personal details first', 400);

  const defs = await requiredDocs(pilot.vehicleType!);
  const have = new Map((pilot.kycDocs ?? []).map((d) => [d.docId, d]));
  const wrong = new Set(pilot.kycRejectedDocs ?? []);
  const missing = defs.filter((d) => d.required && (!have.has(d.id) || wrong.has(d.id))).map((d) => d.label);
  if (missing.length) throw new AppError('KYC_DOCS_MISSING', `Please upload: ${missing.join(', ')}`, 400);

  // Look at the files again: an upload link stays usable for 10 minutes, so a file can be replaced after it was saved
  // (this also covers drafts saved before the check existed). Not after a rejection: documents that were not sent back
  // are locked there, so the pilot could not fix one.
  if (pilot.kycStatus !== 'rejected') {
    await Promise.all(defs.map((d) => (have.has(d.id) ? assertRealKycFiles(have.get(d.id)!, d) : null)));
  }

  // The RC plate is the vehicle number everywhere else (rides, admin).
  const rcPlate = metaObj(have.get('rc')?.meta).vehicleNumber;
  const now = new Date();
  const updated = await Pilot.findOneAndUpdate(
    { _id: pilotId, kycStatus: { $in: EDITABLE } },
    {
      $set: {
        ...(rcPlate ? { vehicleNumber: rcPlate } : {}),
        kycStatus: 'pending',
        onboardingCompleted: true,
        kycSubmittedAt: now,
        kycRulesAcceptedAt: now,
        kycRejectReason: null,
        kycRejectedDocs: [],
        // Documents already APPROVED stay approved; everything else is awaiting review.
        kycDocs: (pilot.kycDocs ?? []).map((d) => ({
          ...d,
          meta: metaObj(d.meta),
          status: d.status === 'approved' ? 'approved' : 'pending',
          rejectReason: undefined,
        })),
      },
    },
    { returnDocument: 'after' },
  );
  if (!updated) throw new AppError('KYC_PENDING', 'Your documents are already under review', 409);
  return status(pilotId);
}

/** A stored per-document status wins; older documents are derived from the application's status. */
function docReviewStatus(stored: string | null | undefined, kyc: string): 'PENDING' | 'APPROVED' | 'REJECTED' {
  if (stored === 'approved' || stored === 'rejected') return stored === 'approved' ? 'APPROVED' : 'REJECTED';
  return kyc === 'approved' ? 'APPROVED' : 'PENDING';
}

type DocState = 'pending' | 'uploaded' | 'in_review' | 'approved' | 'action_needed';

/** Everything the pilot app needs for the checklist hub, the review tracker and the payout card. */
export async function status(pilotId: string) {
  const p = await Pilot.findById(pilotId).lean();
  if (!p) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  const kyc = p.kycStatus ?? 'not_started';
  const defs = p.vehicleType ? await requiredDocs(p.vehicleType) : [];
  const have = new Map((p.kycDocs ?? []).map((d) => [d.docId, d]));
  const wrong = new Set(p.kycRejectedDocs ?? []);

  const documents = defs.map((def) => {
    const d = have.get(def.id);
    const flagged = kyc === 'rejected' && wrong.has(def.id);
    const state: DocState = flagged
      ? 'action_needed'
      : !d
        ? 'pending'
        : kyc === 'approved'
          ? 'approved'
          : kyc === 'pending'
            ? 'in_review'
            : 'uploaded';
    const rejectReason = flagged ? (d?.rejectReason ?? p.kycRejectReason ?? null) : null;
    return {
      ...def,
      state,
      /** Per-document review status: NOT_UPLOADED | PENDING | APPROVED | REJECTED. */
      status: !d ? 'NOT_UPLOADED' : flagged ? 'REJECTED' : docReviewStatus(d.status, kyc),
      rejectionReason: rejectReason,
      rejectReason,
      meta: metaObj(d?.meta),
      uploaded: !!d,
    };
  });

  // Pilots already submitted/approved can never re-edit details (locked), so never send them back to the form.
  // Also accept an ops-set `gender` when `declaredGender` is missing (older/approved accounts).
  const profileDone =
    kyc === 'pending' ||
    kyc === 'approved' ||
    !!(p.name && p.dob && (p.declaredGender ?? p.gender) && p.vehicleType && (p.cityId || p.citySlug));
  return {
    status: kyc,
    /** draft → submitted → approved / rejected */
    onboarding: kyc === 'pending' ? 'submitted' : kyc === 'not_started' ? 'draft' : kyc,
    rejectReason: kyc === 'rejected' ? (p.kycRejectReason ?? null) : null,
    rejectedDocs: kyc === 'rejected' ? (p.kycRejectedDocs ?? []) : [],
    submittedAt: p.kycSubmittedAt ?? null,
    reviewedAt: p.kycReviewedAt ?? null,
    profile: {
      language: p.language ?? 'en',
      citySlug: p.citySlug ?? null,
      vehicleType: p.vehicleType ?? null,
      name: p.name ?? null,
      dob: p.dob ? p.dob.toISOString().slice(0, 10) : null,
      gender: p.declaredGender ?? p.gender ?? null,
      referralCode: p.referredByCode ?? null,
      complete: profileDone,
    },
    /** Prila Shakthi settings for the pilot app (card shown only when `eligible`). */
    shakthi: {
      eligible: kyc === 'approved' && p.gender === 'female',
      onlyMode: p.shakthiOnlyMode === true,
      allowDaytimeParcels: p.shakthiAllowDaytimeParcels === true,
      safetyPaused: p.safetyPaused === true,
    },
    /** Gender cannot be edited once documents are submitted. */
    genderLocked: kyc === 'pending' || kyc === 'approved',
    name: p.name ?? null,
    vehicleType: p.vehicleType ?? null,
    vehicleNumber: p.vehicleNumber ?? null,
    documents,
    uploadedDocs: (p.kycDocs ?? []).map((d) => d.docId),
    payoutSet: !!p.payout?.method,
    /** Server-side online intent (last POST /pilot/online). The app restores its Online toggle from this at startup. */
    online: p.online === true,
    canSubmit:
      profileDone &&
      (kyc === 'not_started' || kyc === 'rejected') &&
      documents.every((d) => !d.required || (d.uploaded && d.state !== 'action_needed')),
  };
}

/* ───────────────────────── admin side ───────────────────────── */

/** Cheap call for the admin menu badge (polled every 30 s). */
export async function pendingCount() {
  const [count, oldest] = await Promise.all([
    Pilot.countDocuments({ kycStatus: 'pending' }),
    Pilot.findOne({ kycStatus: 'pending' }).sort({ kycSubmittedAt: 1 }).select('kycSubmittedAt name vehicleType').lean(),
  ]);
  const newest = count
    ? await Pilot.findOne({ kycStatus: 'pending' }).sort({ kycSubmittedAt: -1 }).select('_id name vehicleType kycSubmittedAt').lean()
    : null;
  return {
    pending: count,
    oldestSubmittedAt: oldest?.kycSubmittedAt ?? null,
    newest: newest
      ? { id: String(newest._id), name: newest.name ?? null, vehicleType: newest.vehicleType ?? null, submittedAt: newest.kycSubmittedAt ?? null }
      : null,
  };
}

export async function list(kycStatus: 'pending' | 'approved' | 'rejected', page: number, limit: number) {
  const filter = { kycStatus };
  const sort: Record<string, 1 | -1> = kycStatus === 'pending' ? { kycSubmittedAt: 1 } : { kycReviewedAt: -1 };
  const [rows, total] = await Promise.all([
    Pilot.find(filter)
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      .select('name phone gender vehicleType vehicleNumber cityId kycSubmittedAt kycReviewedAt kycReviewedBy kycRejectReason')
      .lean(),
    Pilot.countDocuments(filter),
  ]);
  return {
    items: rows.map((p) => ({
      id: String(p._id),
      name: p.name ?? null,
      phone: p.phone,
      vehicleType: p.vehicleType ?? null,
      vehicleNumber: p.vehicleNumber ?? null,
      gender: p.gender && p.gender !== 'unspecified' ? p.gender : null,
      submittedAt: p.kycSubmittedAt ?? null,
      reviewedAt: p.kycReviewedAt ?? null,
      reviewedBy: p.kycReviewedBy ?? null,
      rejectReason: p.kycRejectReason ?? null,
    })),
    page,
    limit,
    total,
  };
}

export async function detail(pilotId: string) {
  assertObjectId(pilotId);
  const p = await Pilot.findById(pilotId).lean();
  if (!p) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  const defs = await requiredDocs(p.vehicleType ?? 'bike');
  const label = new Map(defs.map((d) => [d.id, d.label]));
  const city = p.cityId ? await City.findById(p.cityId).select('name').lean() : null;
  const fieldLabels = new Map(defs.map((d) => [d.id, new Map(d.fields.map((f) => [f.key, f.label]))]));
  const docs = await Promise.all(
    (p.kycDocs ?? []).map(async (d) => ({
      docId: d.docId,
      label: label.get(d.docId) ?? d.docId,
      isPdf: d.key.toLowerCase().endsWith('.pdf'),
      url: await signedGetUrl(d.key, 300), // 5-minute link; reopen the page for a fresh one
      backUrl: d.backKey ? await signedGetUrl(d.backKey, 300) : null,
      /** Typed fields the pilot entered, with readable labels, to compare against the photo. */
      fields: Object.entries(metaObj(d.meta)).map(([k, v]) => ({ field: k, label: fieldLabels.get(d.docId)?.get(k) ?? k, value: v })),
      status: d.status ?? (p.kycStatus === 'approved' ? 'approved' : 'pending'),
      rejectReason: d.rejectReason ?? null,
      uploadedAt: d.uploadedAt ?? null,
    })),
  );
  return {
    id: String(p._id),
    name: p.name ?? null,
    phone: p.phone,
    city: city?.name ?? null,
    vehicleType: p.vehicleType ?? null,
    vehicleNumber: p.vehicleNumber ?? null,
    gender: p.gender && p.gender !== 'unspecified' ? p.gender : null,
    /** What the pilot declared at sign-up; the admin confirms it from the ID before approving. */
    declaredGender: p.declaredGender ?? null,
    dob: p.dob ? p.dob.toISOString().slice(0, 10) : null,
    age: ageFromDob(p.dob ?? null),
    referralCode: p.referredByCode ?? null,
    language: p.language ?? 'en',
    payout: p.payout?.method
      ? {
          method: p.payout.method,
          holderName: p.payout.holderName ?? null,
          accountLast4: p.payout.accountLast4 ?? null,
          ifsc: p.payout.ifsc ?? null,
          upiId: p.payout.upiId ?? null,
        }
      : null,
    status: p.kycStatus ?? 'not_started',
    submittedAt: p.kycSubmittedAt ?? null,
    reviewedAt: p.kycReviewedAt ?? null,
    reviewedBy: p.kycReviewedBy ?? null,
    rejectReason: p.kycRejectReason ?? null,
    rejectedDocs: p.kycRejectedDocs ?? [],
    documents: docs,
    missingRequired: defs.filter((d) => d.required && !(p.kycDocs ?? []).some((k) => k.docId === d.id)).map((d) => d.label),
    linksExpireInSec: 300,
  };
}

/**
 * Pilot.gender is read by the Prila Shakthi filter. Only Admin writes it (KYC review).
 * Verifying a pilot as female opts them in (Shakthi-Only Mode ON the first time; later edits keep their choice);
 * anyone else is opted out.
 */
function genderFields(gender: 'female' | 'male' | 'other', previous?: string | null) {
  const female = gender === 'female';
  return {
    gender,
    shaktiOptIn: female,
    ...(female ? (previous === 'female' ? {} : { shakthiOnlyMode: true }) : { shakthiOnlyMode: false, shakthiAllowDaytimeParcels: false }),
  };
}

export async function setGender(actor: string, pilotId: string, gender: 'female' | 'male' | 'other') {
  assertObjectId(pilotId);
  const before = await Pilot.findById(pilotId).select('gender shaktiOptIn').lean();
  if (!before) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  await Pilot.updateOne({ _id: pilotId }, { $set: genderFields(gender, before.gender) });
  await AdminAuditLog.create({
    actor,
    action: 'pilot.gender_verify',
    key: 'pilot',
    before: { gender: before.gender },
    after: { gender },
    meta: { pilotId },
  });
  return { id: pilotId, gender };
}

export async function approve(actor: string, pilotId: string, gender?: 'female' | 'male' | 'other') {
  assertObjectId(pilotId);
  const before = await Pilot.findById(pilotId).lean();
  if (!before) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  const selfie = (before.kycDocs ?? []).find((d) => d.docId === 'selfie');
  const defs = await requiredDocs(before.vehicleType ?? 'bike');
  const missing = defs.filter((d) => d.required && !(before.kycDocs ?? []).some((k) => k.docId === d.id)).map((d) => d.label);
  if (missing.length) throw new AppError('KYC_DOCS_MISSING', `Missing: ${missing.join(', ')}`, 400);
  // Ops confirm gender from the ID before approving; if they did not touch it, the pilot's declared gender is stored.
  const verifiedGender = gender ?? (before.gender === 'unspecified' || !before.gender ? before.declaredGender : undefined);
  const updated = await Pilot.findOneAndUpdate(
    { _id: pilotId, kycStatus: 'pending' },
    {
      $set: {
        kycStatus: 'approved',
        kycReviewedAt: new Date(),
        kycReviewedBy: actor,
        kycRejectReason: null,
        kycRejectedDocs: [],
        kycDocs: (before.kycDocs ?? []).map((d) => ({ ...d, meta: metaObj(d.meta), status: 'approved', rejectReason: undefined })),
        ...(selfie ? { photoKey: selfie.key } : {}),
        ...(verifiedGender ? genderFields(verifiedGender, before.gender) : {}),
      },
    },
    { returnDocument: 'after' },
  );
  if (!updated) throw new AppError('KYC_NOT_PENDING', 'Already reviewed by someone else. Refresh the list.', 409);
  await AdminAuditLog.create({
    actor,
    action: 'kyc.approve',
    key: 'pilot',
    before: { kycStatus: before.kycStatus },
    after: { kycStatus: 'approved' },
    meta: { pilotId },
  });
  void notifyPilot(pilotId, 'KYC_APPROVED');
  await reevaluatePilotReferral(pilotId); // never throws
  return { id: pilotId, status: 'approved' };
}

export async function reject(
  actor: string,
  pilotId: string,
  reason: string,
  docIds: string[],
  docReasons: Array<{ docId: string; reason: string }> = [],
) {
  assertObjectId(pilotId);
  const before = await Pilot.findById(pilotId).lean();
  if (!before) throw new AppError('NOT_FOUND', 'Pilot not found', 404);
  const uploaded = new Set((before.kycDocs ?? []).map((d) => d.docId));
  const perDoc = new Map(docReasons.filter((d) => uploaded.has(d.docId)).map((d) => [d.docId, d.reason.trim()]));
  const wrong = [...new Set([...docIds, ...perDoc.keys()])].filter((d) => uploaded.has(d));
  // Ids that were never uploaded are dropped above; with nothing left, every document would stay locked and the
  // pilot could only resubmit the same files. Refuse before writing anything.
  if (wrong.length === 0) {
    throw new AppError('KYC_REJECT_NO_DOCS', 'Select at least one uploaded document for the pilot to re-upload', 400);
  }
  const updated = await Pilot.findOneAndUpdate(
    { _id: pilotId, kycStatus: 'pending' },
    {
      $set: {
        kycStatus: 'rejected',
        kycReviewedAt: new Date(),
        kycReviewedBy: actor,
        kycRejectReason: reason.trim(),
        kycRejectedDocs: wrong,
        // Only the flagged documents change: they become `rejected` with their own reason (falls back to the overall
        // one). Every other document keeps its status (approved stays approved, pending stays pending).
        kycDocs: (before.kycDocs ?? []).map((d) =>
          wrong.includes(d.docId)
            ? { ...d, meta: metaObj(d.meta), status: 'rejected', rejectReason: perDoc.get(d.docId) ?? reason.trim() }
            : { ...d, meta: metaObj(d.meta), status: d.status ?? 'pending', rejectReason: undefined },
        ),
      },
    },
    { returnDocument: 'after' },
  );
  if (!updated) throw new AppError('KYC_NOT_PENDING', 'Already reviewed by someone else. Refresh the list.', 409);
  await AdminAuditLog.create({
    actor,
    action: 'kyc.reject',
    key: 'pilot',
    before: { kycStatus: before.kycStatus },
    after: { kycStatus: 'rejected', reason: reason.trim(), docs: wrong },
    meta: { pilotId },
  });
  void notifyPilot(pilotId, 'KYC_REJECTED', reason.trim());
  return { id: pilotId, status: 'rejected' };
}
