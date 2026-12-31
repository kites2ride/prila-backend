import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'node:crypto';
import { env } from '../../config/env.js';
import { TtlCache } from '../../lib/cache.js';
import { AppError } from '../../lib/errors.js';
import { createLogger } from '../../lib/logger.js';

function r2Configured(): boolean {
  const e = env();
  return Boolean(e.R2_ACCOUNT_ID && e.R2_ACCESS_KEY_ID && e.R2_SECRET_ACCESS_KEY && e.R2_BUCKET);
}

let sharedClient: { envRef: ReturnType<typeof env>; s3: S3Client } | undefined;

/** One R2 client for the whole process (building one per call cost more than the signing itself). Rebuilt only if the env is reloaded. */
export function r2Client(): S3Client {
  const e = env();
  if (sharedClient?.envRef !== e) {
    sharedClient = {
      envRef: e,
      s3: new S3Client({
        region: 'auto',
        endpoint: `https://${e.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        credentials: {
          accessKeyId: e.R2_ACCESS_KEY_ID,
          secretAccessKey: e.R2_SECRET_ACCESS_KEY,
        },
      }),
    };
  }
  return sharedClient.s3;
}

/** KYC + student-ID objects live in the private bucket; everything else (admin banners, branding) in the public one. */
const PRIVATE_PREFIXES = ['kyc/', 'student/'];

export function bucketForKey(key: string): string {
  const e = env();
  return PRIVATE_PREFIXES.some((p) => key.startsWith(p)) ? e.R2_PRIVATE_BUCKET : e.R2_BUCKET;
}

const KYC_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
const STUDENT_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
/** The extension is derived from the (allow-listed) content type, never taken from the client. */
const EXT_BY_TYPE: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};
/** Plain lowercase path segments only: no '..', backslashes, empty segments, uppercase tricks or odd characters. */
const SAFE_FOLDER = /^[a-z0-9_-]+(\/[a-z0-9_-]+)*$/;
/** Folders only an admin may presign into (public, e.g. banners). Riders / pilots get only their private folder. */
const ADMIN_FOLDERS = new Set(['uploads', 'branding', 'banners']);

/**
 * Presigned PUT. KYC uploads are forced into `kyc/<pilotId>/` (private: no public URL is
 * returned, admins view them through short-lived signed GET links). Other folders keep
 * the old behaviour.
 */
export async function createPresignedUpload(
  input: { folder: string; contentType: string; extension?: string; sizeBytes?: number },
  user?: { sub: string; typ: string },
) {
  if (!SAFE_FOLDER.test(input.folder)) {
    throw new AppError('VALIDATION_ERROR', 'Invalid upload folder', 400);
  }
  const root = input.folder.split('/')[0]!;
  const isKyc = root === 'kyc';
  const isStudent = root === 'student';
  if (!isKyc && !isStudent && !(user?.typ === 'admin' && ADMIN_FOLDERS.has(root))) {
    throw new AppError('FORBIDDEN', 'Uploads to this folder are not allowed', 403);
  }
  if (!EXT_BY_TYPE[input.contentType]) {
    throw new AppError('VALIDATION_ERROR', 'Unsupported file type (JPG, PNG, WEBP or PDF only)', 400);
  }
  if (isKyc) {
    if (user?.typ !== 'pilot') throw new AppError('FORBIDDEN', 'Only pilots upload KYC documents', 403);
    if (!KYC_TYPES.has(input.contentType)) {
      throw new AppError('VALIDATION_ERROR', 'Upload a photo (JPG / PNG / WEBP) or a PDF', 400);
    }
  }
  if (isStudent) {
    if (user?.typ !== 'access') throw new AppError('FORBIDDEN', 'Only riders upload Student ID photos', 403);
    if (!STUDENT_TYPES.has(input.contentType)) {
      throw new AppError('VALIDATION_ERROR', 'Upload a photo (JPG / PNG / WEBP)', 400);
    }
  }
  // Size cap: sizeBytes is signed into the URL as Content-Length, so R2 rejects any body of another length.
  // Without it a presigned PUT has no size limit at all (up to 5 GB), so it is required unless the operator has
  // explicitly switched UPLOAD_REQUIRE_SIZE off for legacy app builds.
  const maxBytes = env().UPLOAD_MAX_BYTES;
  if (input.sizeBytes !== undefined && input.sizeBytes > maxBytes) {
    throw new AppError('VALIDATION_ERROR', `File too large (max ${Math.floor(maxBytes / 1024 / 1024)} MB)`, 400, { maxBytes });
  }
  if (input.sizeBytes === undefined && env().UPLOAD_REQUIRE_SIZE) {
    throw new AppError('VALIDATION_ERROR', 'sizeBytes is required', 400);
  }
  if (!r2Configured()) {
    throw new AppError('UPLOADS_DISABLED', 'R2 is not configured', 503);
  }
  const e = env();
  const ext = EXT_BY_TYPE[input.contentType]!;
  const folder = isKyc ? `kyc/${user!.sub}` : isStudent ? `student/${user!.sub}` : input.folder.replace(/\/$/, '');
  const key = `${folder}/${randomUUID()}.${ext}`;
  const command = new PutObjectCommand({
    Bucket: bucketForKey(key),
    Key: key,
    ContentType: input.contentType,
    // Signed Content-Length: the upload only succeeds with a body of exactly this size.
    ...(input.sizeBytes !== undefined ? { ContentLength: input.sizeBytes } : {}),
  });
  const uploadUrl = await getSignedUrl(r2Client(), command, { expiresIn: 600 });
  const publicUrl =
    !isKyc && !isStudent && e.R2_PUBLIC_BASE_URL ? `${e.R2_PUBLIC_BASE_URL.replace(/\/$/, '')}/${key}` : isKyc || isStudent ? null : key;
  return { uploadUrl, publicUrl, key, expiresInSec: 600 };
}

/** Content type by key extension: the reverse of EXT_BY_TYPE, plus `jpeg`. Undefined for anything else. */
function typeForKey(key: string): string | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(key)?.[1]?.toLowerCase();
  return Object.keys(EXT_BY_TYPE).find((t) => EXT_BY_TYPE[t] === (ext === 'jpeg' ? 'jpg' : ext));
}

/**
 * Short-lived download link for a private object (KYC documents, pilot photo).
 * The presigned PUT does not bind Content-Type, so the stored type is whatever the uploader sent (even text/html).
 * The link therefore always overrides it: a safe type from the key's extension, and `attachment` so a browser saves
 * the file instead of opening it. `<img>` and the apps' image widgets ignore the disposition.
 */
export async function signedGetUrl(key: string, expiresInSec = 300): Promise<string | null> {
  if (!r2Configured() || !key) return null;
  const command = new GetObjectCommand({
    Bucket: bucketForKey(key),
    Key: key,
    ResponseContentDisposition: 'attachment',
    ResponseContentType: typeForKey(key) ?? 'application/octet-stream',
  });
  return getSignedUrl(r2Client(), command, { expiresIn: expiresInSec });
}

/** The longest signature below (WEBP) is 12 bytes. */
const HEAD_BYTES = 16;
/** Whole check, SDK retries included. */
const HEAD_TIMEOUT_MS = 5_000;

let logger: ReturnType<typeof createLogger> | null = null;
function log() {
  logger ??= createLogger();
  return logger;
}

/** Real file type from its first bytes, or null (HTML, empty, truncated, anything not allowed). */
function detectType(head: Uint8Array): string | null {
  const s = Buffer.from(head).toString('latin1');
  if (s.startsWith('%PDF-')) return 'application/pdf';
  if (s.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (s.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (s.startsWith('RIFF') && s.slice(8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * Reads the first bytes of an uploaded KYC object and refuses it unless they are a real PDF under a .pdf key or a real
 * photo under a photo key. JPEG / PNG / WEBP may stand in for each other: Android's image picker re-encodes gallery
 * photos as JPEG but keeps their .png / .webp name. Missing or wrong file: 400. Storage failing: 503, never "accept
 * unverified".
 * Without R2 (local dev, tests) nothing can have been uploaded, so there is nothing to read; production refuses instead.
 */
export async function assertRealKycFile(key: string, label: string): Promise<void> {
  if (!r2Configured()) {
    if (env().NODE_ENV === 'production') throw new AppError('UPLOADS_DISABLED', 'R2 is not configured', 503);
    return;
  }
  let head: Uint8Array;
  try {
    const res = await r2Client().send(
      new GetObjectCommand({ Bucket: bucketForKey(key), Key: key, Range: `bytes=0-${HEAD_BYTES - 1}` }),
      { abortSignal: AbortSignal.timeout(HEAD_TIMEOUT_MS) },
    );
    head = (await res.Body?.transformToByteArray()) ?? new Uint8Array();
  } catch (err) {
    const name = (err as Error | undefined)?.name;
    if (name === 'NoSuchKey') {
      throw new AppError('VALIDATION_ERROR', `${label}: we did not receive this file. Please upload it again`, 400);
    }
    // InvalidRange = an empty object: it falls through to "not a valid photo or PDF".
    if (name !== 'InvalidRange') {
      const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      log().error({ errName: name, status }, 'KYC file check failed: storage error');
      throw new AppError('UPLOAD_FAILED', 'We could not check your file right now. Please try again in a moment.', 503);
    }
    head = new Uint8Array();
  }
  const kind = (type: string | null | undefined) => type?.split('/')[0]; // 'image' or 'application' (PDF)
  const detected = detectType(head);
  if (!detected || kind(detected) !== kind(typeForKey(key))) {
    throw new AppError('VALIDATION_ERROR', `${label}: this is not a valid photo or PDF. Please upload the file again`, 400);
  }
}

const PHOTO_URL_TTL_SEC = 3600;
/** Reused for 45 of the 60 minutes a link lives, so whoever gets it has at least 15 minutes to load the photo. */
const photoUrls = new TtlCache(45 * 60_000, 2_000);

/** 1-hour link to a pilot photo for the rider's card. The app polls every 2 s: signed once, then served from memory. */
export async function pilotPhotoUrl(photoKey: string): Promise<string | null> {
  const hit = photoUrls.get<string>(photoKey);
  if (hit) return hit;
  const url = await signedGetUrl(photoKey, PHOTO_URL_TTL_SEC);
  if (url) photoUrls.set(photoKey, url);
  return url;
}
