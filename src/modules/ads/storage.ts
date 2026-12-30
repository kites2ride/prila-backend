import { PutObjectCommand } from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { r2Client } from '../uploads/service.js';

/** Whole upload, SDK retries included. Images are at most 250 KB. */
const R2_UPLOAD_TIMEOUT_MS = 15_000;

export function uploadsRoot(): string {
  return path.resolve(env().UPLOADS_DIR || 'uploads');
}

function r2Ready(): boolean {
  const e = env();
  return Boolean(e.R2_ACCOUNT_ID && e.R2_ACCESS_KEY_ID && e.R2_SECRET_ACCESS_KEY && e.R2_BUCKET && e.R2_PUBLIC_BASE_URL);
}

/**
 * Stores a WebP creative and returns its public URL.
 * R2 when fully configured (incl. R2_PUBLIC_BASE_URL), otherwise `<UPLOADS_DIR>/ads/<uuid>.webp`
 * served at `/uploads/ads/<uuid>.webp`.
 */
export async function storeAdImage(buf: Buffer, origin: string, folder = 'ads'): Promise<string> {
  const e = env();
  const name = `${randomUUID()}.webp`;
  if (r2Ready()) {
    const key = `${folder}/${name}`;
    const signal = AbortSignal.timeout(R2_UPLOAD_TIMEOUT_MS);
    try {
      await r2Client().send(
        new PutObjectCommand({
          Bucket: e.R2_BUCKET,
          Key: key,
          Body: buf,
          ContentType: 'image/webp',
          CacheControl: 'public, max-age=31536000, immutable',
        }),
        { abortSignal: signal },
      );
    } catch (err) {
      if (signal.aborted) throw new AppError('UPLOAD_FAILED', 'Image storage is not responding. Please try again.', 503);
      throw err;
    }
    return `${e.R2_PUBLIC_BASE_URL.replace(/\/$/, '')}/${key}`;
  }
  const dir = path.join(uploadsRoot(), folder);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, name), buf);
  const base = (e.PUBLIC_BASE_URL || origin).replace(/\/$/, '');
  return `${base}/uploads/${folder}/${name}`;
}
