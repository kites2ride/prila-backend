import type { FastifyInstance } from 'fastify';
import { ok } from '../../lib/envelope.js';
import { authenticateAdmin, authenticateRider } from '../../plugins/auth.js';
import { pageSchema } from '../admin/schemas.js';
import {
  availableCouponsSchema,
  couponCreateSchema,
  couponPatchSchema,
  couponReactivateSchema,
  couponToggleSchema,
  validateCouponSchema,
} from './schemas.js';
import * as svc from './service.js';

export async function couponRoutes(app: FastifyInstance) {
  // Customer
  app.get('/coupons/available', { preHandler: authenticateRider }, async (req, reply) => {
    const q = availableCouponsSchema.parse(req.query);
    return reply.send(ok(await svc.listAvailable(req.user.sub, q)));
  });

  app.post('/coupons/validate', { preHandler: authenticateRider }, async (req, reply) => {
    const body = validateCouponSchema.parse(req.body);
    return reply.send(ok(await svc.validateForRider(req.user.sub, body)));
  });

  // Admin (audited in the service)
  app.get('/admin/coupons', { preHandler: authenticateAdmin }, async (_req, reply) => {
    return reply.send(ok(await svc.adminList()));
  });

  app.post('/admin/coupons', { preHandler: authenticateAdmin }, async (req, reply) => {
    const body = couponCreateSchema.parse(req.body);
    return reply.send(ok(await svc.adminCreate(req.user.sub, body)));
  });

  app.patch('/admin/coupons/:id', { preHandler: authenticateAdmin }, async (req, reply) => {
    const body = couponPatchSchema.parse(req.body);
    return reply.send(ok(await svc.adminUpdate(req.user.sub, (req.params as { id: string }).id, body)));
  });

  app.patch('/admin/coupons/:id/toggle', { preHandler: authenticateAdmin }, async (req, reply) => {
    const body = couponToggleSchema.parse(req.body ?? {});
    return reply.send(ok(await svc.adminToggle(req.user.sub, (req.params as { id: string }).id, body.isActive)));
  });

  app.post('/admin/coupons/:id/reactivate', { preHandler: authenticateAdmin }, async (req, reply) => {
    const body = couponReactivateSchema.parse(req.body);
    return reply.send(ok(await svc.adminReactivate(req.user.sub, (req.params as { id: string }).id, body)));
  });

  app.get('/admin/coupons/:id/redemptions', { preHandler: authenticateAdmin }, async (req, reply) => {
    const q = pageSchema.parse(req.query);
    return reply.send(ok(await svc.adminRedemptions((req.params as { id: string }).id, q.page, q.limit)));
  });
}
