import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ok } from '../../lib/envelope.js';
import { authenticateAdmin } from '../../plugins/auth.js';
import { pageSchema } from '../admin/schemas.js';
import { FRAUD_FLAG_STATUSES, FRAUD_FLAG_TYPES } from './model.js';
import * as svc from './service.js';

const listSchema = pageSchema.extend({
  status: z.enum(FRAUD_FLAG_STATUSES).optional(),
  type: z.enum(FRAUD_FLAG_TYPES).optional(),
});

const reviewSchema = z.object({
  status: z.enum(['dismissed', 'actioned']),
  note: z.string().trim().max(500).optional(),
});

export async function fraudRoutes(app: FastifyInstance) {
  app.get('/admin/fraud/flags', { preHandler: authenticateAdmin }, async (req, reply) => {
    return reply.send(ok(await svc.listFlags(listSchema.parse(req.query))));
  });

  app.patch('/admin/fraud/flags/:id', { preHandler: authenticateAdmin }, async (req, reply) => {
    const body = reviewSchema.parse(req.body);
    return reply.send(ok(await svc.reviewFlag(req.user.sub, (req.params as { id: string }).id, body)));
  });
}
