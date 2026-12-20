import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ok } from '../../lib/envelope.js';
import { AppError } from '../../lib/errors.js';
import { assertAccountActive, assertAdminStillListed, isRefreshToken, verifyRequestJwt } from '../../plugins/auth.js';
import { presignSchema } from './schemas.js';
import * as uploadService from './service.js';

async function authenticateAnyUser(req: FastifyRequest, _reply: FastifyReply) {
  await verifyRequestJwt(req);
  const typ = req.user.typ;
  if (isRefreshToken(req.user)) throw new AppError('UNAUTHORIZED', 'Invalid or missing token', 401);
  if (typ !== 'access' && typ !== 'pilot' && typ !== 'admin') {
    throw new AppError('FORBIDDEN', 'Forbidden', 403);
  }
  if (typ === 'admin') assertAdminStillListed(req.user.sub);
  else await assertAccountActive(typ, req.user.sub);
}

export async function uploadRoutes(app: FastifyInstance) {
  app.post('/uploads/presign', { preHandler: authenticateAnyUser }, async (req, reply) => {
    const body = presignSchema.parse(req.body);
    const data = await uploadService.createPresignedUpload(body, req.user);
    return reply.send(ok(data));
  });
}
