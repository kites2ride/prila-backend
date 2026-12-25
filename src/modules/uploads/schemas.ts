import { z } from 'zod';

/** Hard schema ceiling; the effective limit is env UPLOAD_MAX_BYTES (default 5 MiB), checked in the service. */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

export const presignSchema = z.object({
  folder: z.string().min(1).max(64).default('uploads'),
  contentType: z.string().min(3).max(128),
  extension: z.string().max(16).optional(),
  /** Exact byte size of the file about to be uploaded (max UPLOAD_MAX_BYTES). Signed into the URL: R2 rejects a body of any other length. Required unless UPLOAD_REQUIRE_SIZE=false. */
  sizeBytes: z.number().int().min(1).max(MAX_UPLOAD_BYTES).optional(),
});
