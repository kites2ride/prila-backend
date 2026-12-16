import type { FastifyInstance } from 'fastify';
import { ok } from '../../lib/envelope.js';
import { authenticateAdmin, authenticateRider } from '../../plugins/auth.js';
import { supportConfigUpdateSchema, ticketCreateSchema } from './schemas.js';
import * as svc from './service.js';
import { createTicket, listTickets } from './tickets.js';

export async function supportRoutes(app: FastifyInstance) {
  // Pre-login: both apps read the helpline numbers before the user signs in.
  app.get('/public/support-config', async (_req, reply) => {
    const data = await svc.getPublicSupportConfig();
    return reply.header('Cache-Control', 'public, max-age=300').send(ok(data));
  });

  app.get('/admin/settings/support', { preHandler: authenticateAdmin }, async (_req, reply) =>
    reply.send(ok(await svc.getAdminSupportConfig())),
  );

  app.put('/admin/settings/support', { preHandler: authenticateAdmin }, async (req, reply) => {
    const body = supportConfigUpdateSchema.parse(req.body);
    return reply.send(ok(await svc.updateSupportConfig(req.user.sub, body)));
  });

  app.get('/rider/support/tickets', { preHandler: authenticateRider }, async (req, reply) =>
    reply.send(ok(await listTickets(req.user.sub))),
  );

  app.post('/rider/support/tickets', {
    preHandler: authenticateRider,
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    handler: async (req, reply) => {
      const body = ticketCreateSchema.parse(req.body);
      return reply.code(201).send(ok(await createTicket(req.user.sub, body)));
    },
  });
}
