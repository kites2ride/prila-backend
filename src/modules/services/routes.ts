import type { FastifyInstance } from 'fastify';
import { ok } from '../../lib/envelope.js';
import { authenticateAdmin } from '../../plugins/auth.js';
import { patchServiceSchema, serviceKeyParamSchema } from './schemas.js';
import * as svc from './service.js';

export async function serviceConfigRoutes(app: FastifyInstance) {
  /** Public — customer app home grid. */
  app.get('/config/services', async (_req, reply) => {
    const list = await svc.listServices();
    return reply.send(
      ok({
        services: list.map(({ updatedAt: _u, ...s }) => s),
      }),
    );
  });

  // NOTE: `/admin/services` (+ `/:type`) already exists for ServiceType fares/enabled — keep this
  // visibility control on its own path so the Services & Fares page is untouched.
  app.get('/admin/service-visibility', { preHandler: authenticateAdmin }, async (_req, reply) => {
    return reply.send(ok({ services: await svc.listServices() }));
  });

  app.patch(
    '/admin/service-visibility/:serviceKey',
    { preHandler: authenticateAdmin },
    async (req, reply) => {
      const key = serviceKeyParamSchema.parse((req.params as { serviceKey: string }).serviceKey);
      const body = patchServiceSchema.parse(req.body);
      return reply.send(ok({ services: await svc.updateService(req.user.sub, key, body) }));
    },
  );

  app.post('/admin/service-visibility/enable-all', { preHandler: authenticateAdmin }, async (req, reply) => {
    return reply.send(ok({ services: await svc.enableAllServices(req.user.sub) }));
  });
}
