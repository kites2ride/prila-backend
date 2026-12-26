import { z } from 'zod';
import { CHAT_BODY_MAX } from './model.js';

/** Control characters except tab / newline. */
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F]/g;
const HTML_TAG_RE = /<\/?[a-z!][^>]*>/i;

export const rideIdParamSchema = z.object({ id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid ride id') });

export const listMessagesQuerySchema = z.object({
  /** ISO time: only messages created after it (incremental polling). */
  after: z.iso.datetime({ offset: true }).optional(),
});

export const sendMessageSchema = z
  .object({
    body: z
      .string()
      .transform((s) => s.replace(CONTROL_RE, '').trim())
      .pipe(
        z
          .string()
          .min(1, 'Message is empty')
          .max(CHAT_BODY_MAX, `At most ${CHAT_BODY_MAX} characters`)
          .refine((s) => !HTML_TAG_RE.test(s), 'Plain text only'),
      ),
  })
  .strict();
