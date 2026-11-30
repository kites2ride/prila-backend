import { z } from 'zod';
import { SERVICE_KEYS } from './model.js';

export const serviceKeyParamSchema = z.enum(SERVICE_KEYS);

export const patchServiceSchema = z
  .object({
    isVisible: z.boolean().optional(),
    isComingSoon: z.boolean().optional(),
    comingSoonMessage: z.string().trim().min(1).max(140).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });
