import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'node:crypto';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';

function r2Configured(): boolean {
  const e = env();
  return Boolean(e.R2_ACCOUNT_ID && e.R2_ACCESS_KEY_ID && e.R2_SECRET_ACCESS_KEY && e.R2_BUCKET);
}

function client(): S3Client {
  const e = env();
  return new S3Client({
    region: 'auto',
    endpoint: `https://${e.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: e.R2_ACCESS_KEY_ID,
      secretAccessKey: e.R2_SECRET_ACCESS_KEY,
    },
  });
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
  input: { folder: string; contentType: string; extension?: string },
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
  if (!r2Configured()) {
    throw new AppError('UPLOADS_DISABLED', 'R2 is not configured', 503);
  }
  const e = env();
  const ext = EXT_BY_TYPE[input.contentType]!;
  const folder = isKyc ? `kyc/${user!.sub}` : isStudent ? `student/${user!.sub}` : input.folder.replace(/\/$/, '');
  const key = `${folder}/${randomUUID()}.${ext}`;
  const command = new PutObjectCommand({
    Bucket: e.R2_BUCKET,
    Key: key,
    ContentType: input.contentType,
  });
  const uploadUrl = await getSignedUrl(client(), command, { expiresIn: 600 });
  const publicUrl =
    !isKyc && !isStudent && e.R2_PUBLIC_BASE_URL ? `${e.R2_PUBLIC_BASE_URL.replace(/\/$/, '')}/${key}` : isKyc || isStudent ? null : key;
  return { uploadUrl, publicUrl, key, expiresInSec: 600 };
}

/** Short-lived download link for a private object (KYC documents, pilot photo). */
export async function signedGetUrl(key: string, expiresInSec = 300): Promise<string | null> {
  if (!r2Configured() || !key) return null;
  const command = new GetObjectCommand({ Bucket: env().R2_BUCKET, Key: key });
  return getSignedUrl(client(), command, { expiresIn: expiresInSec });
}
