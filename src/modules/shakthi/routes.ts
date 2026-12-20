import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ok } from '../../lib/envelope.js';
import { authenticateAdmin, authenticatePilot } from '../../plugins/auth.js';
import * as shakthi from './service.js';

const prefsSchema = z
  .object({
    shakthiOnlyMode: z.boolean().optional(),
    shakthiAllowDaytimeParcels: z.boolean().optional(),
  })
  .refine((v) => v.shakthiOnlyMode !== undefined || v.shakthiAllowDaytimeParcels !== undefined, {
    message: 'Nothing to update',
  });

const listSchema = z.object({
  status: z.enum(['open', 'resolved']).default('open'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

const suspendSchema = z.object({ reason: z.string().trim().min(3).max(300).default('Shakthi safety review') });

export async function shakthiRoutes(app: FastifyInstance) {
  app.patch('/pilot/shakthi-preferences', { preHandler: authenticatePilot }, async (req, reply) => {
    const body = prefsSchema.parse(req.body);
    return reply.send(ok(await shakthi.updatePilotPreferences(req.user.sub, body)));
  });

  app.get('/admin/safety-alerts', { preHandler: authenticateAdmin }, async (req, reply) => {
    const q = listSchema.parse(req.query);
    return reply.send(ok(await shakthi.listSafetyAlerts(q.status, q.page, q.limit)));
  });

  app.post('/admin/pilots/:id/unpause', { preHandler: authenticateAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    return reply.send(ok(await shakthi.unpausePilot(req.user.sub, id)));
  });

  app.post('/admin/pilots/:id/shakthi-suspend', { preHandler: authenticateAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = suspendSchema.parse(req.body ?? {});
    return reply.send(ok(await shakthi.suspendPilotFromAlert(req.user.sub, id, body.reason, app)));
  });

  app.post('/admin/riders/:id/shakthi/clear-flag', { preHandler: authenticateAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    return reply.send(ok(await shakthi.clearRiderFlag(req.user.sub, id)));
  });

  app.post('/admin/riders/:id/shakthi/block', { preHandler: authenticateAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    return reply.send(ok(await shakthi.blockRiderShakthi(req.user.sub, id)));
  });
}
