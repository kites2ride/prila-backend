import type { FastifyInstance } from 'fastify';
import { ok } from '../../lib/envelope.js';
import { authenticateAdmin, authenticateRider } from '../../plugins/auth.js';
import { z } from 'zod';
import { adminGenderSchema, adminSetRiderGender, listRidersForAdmin, adminCorrectRiderDob, adminDobSchema, getRiderProfile, riderProfileSchema, updateRiderProfile } from './riderProfile.js';
import { adminLoginSchema, otpRequestSchema, otpVerifySchema, refreshSchema } from './schemas.js';
import { adminResetRideCode } from './ridePin.js';
import { adminRiderRideHistory, riderRidesQuery } from './riderRideHistory.js';
import { deleteRiderAccount } from './riderAccount.js';
import * as authService from './service.js';

const adminRidersQuery = z.object({
  search: z.string().trim().max(40).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export async function authRoutes(app: FastifyInstance) {
  app.post('/auth/otp/request', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    handler: async (req, reply) => {
      const body = otpRequestSchema.parse(req.body);
      const data = await authService.requestOtp(app, body);
      return reply.send(ok(data));
    },
  });

  app.post('/auth/otp/verify', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    handler: async (req, reply) => {
      const body = otpVerifySchema.parse(req.body);
      const data = await authService.verifyOtp(app, body);
      return reply.send(ok(data));
    },
  });

  /** The signed-in rider's own account facts. `createdAt` = when the account was created (profile "Member since"). */
  app.get('/rider/me', { preHandler: authenticateRider }, async (req, reply) => {
    return reply.send(ok(await getRiderProfile(req.user.sub)));
  });
  /** Same payload as /rider/me (adds `referredByCode` + `canApplyReferral`). */
  app.get('/rider/profile', { preHandler: authenticateRider }, async (req, reply) => {
    return reply.send(ok(await getRiderProfile(req.user.sub)));
  });

  /** Post-OTP profile setup: name, gender, DOB (age gate, locked after first valid save). */
  app.patch('/rider/profile', {
    preHandler: authenticateRider,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    handler: async (req, reply) => {
      const body = riderProfileSchema.parse(req.body);
      return reply.send(ok(await updateRiderProfile(req.user.sub, body)));
    },
  });

  /** Play-Store account deletion: anonymises the rider and ends every session. 409 while a ride is live. */
  app.delete('/rider/account', {
    preHandler: authenticateRider,
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
    handler: async (req, reply) => reply.send(ok(await deleteRiderAccount(req.user.sub))),
  });

  app.get('/admin/riders', { preHandler: authenticateAdmin }, async (req, reply) => {
    const q = adminRidersQuery.parse(req.query);
    return reply.send(ok(await listRidersForAdmin(q.search, q.page, q.limit)));
  });

  /** Customers page: one rider's ride history (newest first) with all-time totals. */
  app.get('/admin/customers/:id/rides', { preHandler: authenticateAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    return reply.send(ok(await adminRiderRideHistory(id, riderRidesQuery.parse(req.query))));
  });

  /** Ops override: a new fixed ride PIN for a rider (support only). Audited. An active ride keeps its own code. */
  app.post('/admin/riders/:id/reset-ride-pin', { preHandler: authenticateAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    await adminResetRideCode(req.user.sub, id);
    return reply.send(ok({ reset: true }));
  });

  /** Admin-only DOB correction for genuine sign-up typos (audited). */
  app.patch('/admin/riders/:id/dob', { preHandler: authenticateAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = adminDobSchema.parse(req.body);
    return reply.send(ok(await adminCorrectRiderDob(req.user.sub, id, body.dob, body.reason)));
  });

  /** Admin/Support-only gender change (locked for the rider once set; drives Prila Shakthi). Audited. */
  app.patch('/admin/riders/:id/gender', { preHandler: authenticateAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = adminGenderSchema.parse(req.body);
    return reply.send(ok(await adminSetRiderGender(req.user.sub, id, body.gender, body.reason)));
  });

  app.post('/auth/refresh', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    handler: async (req, reply) => {
      const body = refreshSchema.parse(req.body);
      const data = await authService.refreshTokens(app, body.refreshToken);
      return reply.send(ok(data));
    },
  });

  app.post('/admin/login', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    handler: async (req, reply) => {
      const body = adminLoginSchema.parse(req.body);
      const data = await authService.adminLogin(app, body.email, body.password);
      return reply.send(ok(data));
    },
  });
}
