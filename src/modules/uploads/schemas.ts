import { z } from 'zod';

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5_242_880

export const presignSchema = z.object({
  folder: z.string().min(1).max(64).default('uploads'),
  contentType: z.string().min(3).max(128),
  extension: z.string().max(16).optional(),
  /** Exact byte size of the file about to be uploaded (max 5 MiB). Signed into the URL: R2 rejects a body of any other length. */
  sizeBytes: z.number().int().min(1).max(MAX_UPLOAD_BYTES).optional(),
});
