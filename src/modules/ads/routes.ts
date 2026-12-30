import multipart from '@fastify/multipart';
import type { FastifyInstance } from 'fastify';
import { ok } from '../../lib/envelope.js';
import { AppError } from '../../lib/errors.js';
import { authenticateAdmin, authenticateRider } from '../../plugins/auth.js';
import { activeAdsQuerySchema, adBodySchema, adListQuerySchema, adPatchSchema, uploadSlotSchema } from './schemas.js';
import * as svc from './service.js';

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);

export async function adsRoutes(app: FastifyInstance) {
  // Encapsulated: multipart parsing only applies to the upload route's scope.
  await app.register(async (up) => {
    await up.register(multipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 5 } });
    up.post('/admin/ads/upload', { preHandler: authenticateAdmin }, async (req, reply) => {
      if (!req.isMultipart()) throw new AppError('VALIDATION_ERROR', 'Expected multipart/form-data', 400);
      let slotRaw: unknown;
      let file: Buffer | null = null;
      let mime = '';
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          if (part.fieldname !== 'file' || file) {
            part.file.resume();
            continue;
          }
          mime = part.mimetype;
          file = await part.toBuffer(); // throws 413 when over 5 MB
        } else if (part.fieldname === 'slot') {
          slotRaw = part.value;
        }
      }
      const slot = uploadSlotSchema.parse(slotRaw);
      if (!file || file.length === 0) throw new AppError('VALIDATION_ERROR', 'Missing "file" field', 400);
      if (!ALLOWED_MIME.has(mime)) throw new AppError('INVALID_IMAGE', 'Only PNG, JPG or WEBP files are allowed', 400);
      const result = await svc.processAndStoreCreative(file, slot, `${req.protocol}://${req.host}`);
      return reply.send(ok(result));
    });
  });

  // Home-promo image upload (any ratio; server resizes + converts to WebP).
  await app.register(async (up) => {
    await up.register(multipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 2 } });
    up.post('/admin/promo/upload', { preHandler: authenticateAdmin }, async (req, reply) => {
      if (!req.isMultipart()) throw new AppError('VALIDATION_ERROR', 'Expected multipart/form-data', 400);
      let file: Buffer | null = null;
      let mime = '';
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          if (part.fieldname !== 'file' || file) {
            part.file.resume();
            continue;
          }
          mime = part.mimetype;
          file = await part.toBuffer();
        }
      }
      if (!file || file.length === 0) throw new AppError('VALIDATION_ERROR', 'Missing "file" field', 400);
      if (!ALLOWED_MIME.has(mime)) throw new AppError('INVALID_IMAGE', 'Only PNG, JPG or WEBP files are allowed', 400);
      return reply.send(ok(await svc.processAndStorePromoImage(file, `${req.protocol}://${req.host}`)));
    });
  });

  app.get('/admin/ads', { preHandler: authenticateAdmin }, async (req, reply) =>
    reply.send(ok(await svc.adminList(adListQuerySchema.parse(req.query)))),
  );
  app.post('/admin/ads', { preHandler: authenticateAdmin }, async (req, reply) =>
    reply.send(ok(await svc.adminCreate(req.user.sub, adBodySchema.parse(req.body)))),
  );
  app.patch('/admin/ads/:id', { preHandler: authenticateAdmin }, async (req, reply) =>
    reply.send(ok(await svc.adminUpdate(req.user.sub, (req.params as { id: string }).id, adPatchSchema.parse(req.body)))),
  );
  app.delete('/admin/ads/:id', { preHandler: authenticateAdmin }, async (req, reply) =>
    reply.send(ok(await svc.adminDelete(req.user.sub, (req.params as { id: string }).id))),
  );

  // Public: which ads to show. No PII.
  app.get('/ads/active', async (req, reply) =>
    reply.send(ok(await svc.listActive(activeAdsQuerySchema.parse(req.query)))),
  );
  // Signed-in riders only (the app shows ads only after login) and limited per rider (see lib/rateLimit.ts), so nobody
  // can inflate an advertiser's counts with anonymous calls.
  const track = { preHandler: authenticateRider, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };
  app.post('/ads/:id/impression', track, async (req, reply) =>
    reply.send(ok(await svc.track((req.params as { id: string }).id, 'impressionsCount'))),
  );
  app.post('/ads/:id/click', track, async (req, reply) =>
    reply.send(ok(await svc.track((req.params as { id: string }).id, 'clicksCount'))),
  );
}
