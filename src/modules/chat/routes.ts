import type { FastifyInstance } from 'fastify';
import { ok } from '../../lib/envelope.js';
import { authenticateAdmin, authenticatePilot, authenticateRider } from '../../plugins/auth.js';
import { listMessagesQuerySchema, rideIdParamSchema, sendMessageSchema } from './schemas.js';
import * as chatService from './service.js';

export async function chatRoutes(app: FastifyInstance) {
  // Rider
  app.get('/rides/:id/messages', { preHandler: authenticateRider }, async (req, reply) => {
    const { id } = rideIdParamSchema.parse(req.params);
    const q = listMessagesQuerySchema.parse(req.query);
    return reply.send(ok(await chatService.listMessages(id, { id: req.user.sub, role: 'rider' }, q.after)));
  });

  app.post('/rides/:id/messages', { preHandler: authenticateRider }, async (req, reply) => {
    const { id } = rideIdParamSchema.parse(req.params);
    const body = sendMessageSchema.parse(req.body);
    return reply.send(ok(await chatService.sendMessage(app, id, { id: req.user.sub, role: 'rider' }, body.body)));
  });

  // Pilot
  app.get('/pilot/rides/:id/messages', { preHandler: authenticatePilot }, async (req, reply) => {
    const { id } = rideIdParamSchema.parse(req.params);
    const q = listMessagesQuerySchema.parse(req.query);
    return reply.send(ok(await chatService.listMessages(id, { id: req.user.sub, role: 'pilot' }, q.after)));
  });

  app.post('/pilot/rides/:id/messages', { preHandler: authenticatePilot }, async (req, reply) => {
    const { id } = rideIdParamSchema.parse(req.params);
    const body = sendMessageSchema.parse(req.body);
    return reply.send(ok(await chatService.sendMessage(app, id, { id: req.user.sub, role: 'pilot' }, body.body)));
  });

  // Admin (read-only)
  app.get('/admin/rides/:id/messages', { preHandler: authenticateAdmin }, async (req, reply) => {
    const { id } = rideIdParamSchema.parse(req.params);
    return reply.send(ok(await chatService.adminListMessages(id)));
  });
}
