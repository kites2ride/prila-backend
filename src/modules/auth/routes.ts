import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ok } from '../../lib/envelope.js';
import { authenticateAdmin, authenticatePilot, authenticateRider, isRefreshToken, revokeAdminToken, verifyRequestJwt } from '../../plugins/auth.js';
import { AppError } from '../../lib/errors.js';
import { disconnectAdminToken } from '../socket/admin.js';
import { z } from 'zod';
import { adminGenderSchema, adminSetRiderGender, listRidersForAdmin, adminCorrectRiderDob, adminDobSchema, getRiderProfile, riderProfileSchema, updateRiderProfile } from './riderProfile.js';
import { adminLoginSchema, logoutSchema, otpRequestSchema, otpVerifySchema, refreshSchema } from './schemas.js';
import { adminResetRideCode, getRiderRidePin, regenerateRiderRidePin } from './ridePin.js';
import { adminRiderRideHistory, riderRidesQuery } from './riderRideHistory.js';
import { deleteRiderAccount } from './riderAccount.js';
import { deletePilotAccount } from './pilotAccount.js';
import { adminLookupDeletedPhone, adminRestoreAccount } from './phoneHistory.js';
import { emitToRider } from '../rides/service.js';
import * as authService from './service.js';

const adminRidersQuery = z.object({
  search: z.string().trim().max(40).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/** Indian mobile, any common spelling (+91 / 91 / 0 prefix, spaces, dashes) -> +91XXXXXXXXXX (the OTP login form). */
const adminPhoneField = z
  .string()
  .trim()
  .max(20)
  .transform((v, ctx) => {
    let d = v.replace(/\D/g, '');
    if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
    else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
    if (!/^[6-9]\d{9}$/.test(d)) {
      ctx.addIssue({ code: 'custom', message: 'Enter a valid 10-digit Indian mobile number' });
      return z.NEVER;
    }
    return authService.normalizePhone(d);
  });
const adminDeletedLookupSchema = z.object({ phone: adminPhoneField });
const adminRestoreSchema = z
  .object({ phone: adminPhoneField.optional(), riderId: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid rider id').optional() })
  .refine((o) => Boolean(o.phone) !== Boolean(o.riderId), { message: 'Provide either phone or riderId' });

export async function authRoutes(app: FastifyInstance) {
  // Per-IP route limits are loose on purpose: carrier CGNAT puts many real users behind one IP. Per-phone limits
  // (cooldown, hourly, daily) in the service are what actually guard SMS cost.
  app.post('/auth/otp/request', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    handler: async (req, reply) => {
      const body = otpRequestSchema.parse(req.body);
      const data = await authService.requestOtp(app, body, { ip: req.ip });
      return reply.send(ok(data));
    },
  });

  app.post('/auth/otp/verify', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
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

  /** The rider's own fixed ride PIN (decrypted for its owner only; created on first read). */
  app.get('/rider/ride-pin', { preHandler: authenticateRider }, async (req, reply) => {
    return reply.send(ok({ ridePin: await getRiderRidePin(req.user.sub) }));
  });

  /**
   * Rider rotates their own fixed ride-start PIN on demand (e.g. Shakthi safety). Returns the new PIN. A ride that has not
   * started yet is re-keyed too (old PIN stops working, failed-attempt counter reset), which also unlocks a locked ride.
   * Rate limit is per rider (see lib/rateLimit.ts).
   */
  app.post('/rider/ride-pin/regenerate', {
    preHandler: authenticateRider,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    handler: async (req, reply) => {
      const data = await regenerateRiderRidePin(req.user.sub);
      if (data.rideId) emitToRider(app, req.user.sub, 'ride:updated', { rideId: data.rideId });
      return reply.send(ok({ ridePin: data.ridePin, rideUpdated: data.rideUpdated }));
    },
  });

  /** Play-Store account deletion: anonymises the rider and ends every session. 409 while a ride is live. */
  app.delete('/rider/account', {
    preHandler: authenticateRider,
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
    handler: async (req, reply) => {
      const data = await deleteRiderAccount(req.user.sub);
      await authService.closeLiveSockets(app, 'rider', req.user.sub);
      return reply.send(ok(data));
    },
  });

  /** Play-Store account deletion for pilots: anonymises the pilot, goes offline, ends every session. 204. 409 ACTIVE_RIDE while on a trip; 409 OUTSTANDING_DUES while dues / disputed dues are owed. */
  app.delete('/pilot/account', {
    preHandler: authenticatePilot,
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
    handler: async (req, reply) => {
      await deletePilotAccount(req.user.sub);
      await authService.closeLiveSockets(app, 'pilot', req.user.sub);
      return reply.code(204).send();
    },
  });

  app.get('/admin/riders', { preHandler: authenticateAdmin }, async (req, reply) => {
    const q = adminRidersQuery.parse(req.query);
    return reply.send(ok(await listRidersForAdmin(q.search, q.page, q.limit)));
  });

  /**
   * Restore deleted account (lookup). POST so the phone stays out of URLs / access logs. The phone is hashed server-side;
   * `{ found: false }` when the number has no deletion history.
   */
  app.post('/admin/riders/deleted-lookup', {
    preHandler: authenticateAdmin,
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    handler: async (req, reply) => {
      const body = adminDeletedLookupSchema.parse(req.body);
      return reply.send(ok(await adminLookupDeletedPhone(body.phone)));
    },
  });

  /** One-time restore of a deleted customer account (by phone or riderId). 409 RESTORE_LIMIT_REACHED after the first. Audited. */
  app.post('/admin/riders/restore', {
    preHandler: authenticateAdmin,
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    handler: async (req, reply) => {
      const body = adminRestoreSchema.parse(req.body);
      return reply.send(ok(await adminRestoreAccount(req.user.sub, body)));
    },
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
    // Counted per account, not per IP: behind a shared mobile-carrier IP other people's refreshes could otherwise stop
    // this user from getting the fresh token their next call (an SOS, for one) needs. Tokens we did not sign: per IP.
    config: {
      rateLimit: {
        max: 30,
        timeWindow: '1 minute',
        hook: 'preHandler',
        keyGenerator: (req: FastifyRequest) => {
          const token = (req.body as { refreshToken?: unknown } | null)?.refreshToken;
          try {
            return `refresh:${app.jwt.verify<{ sub: string }>(String(token)).sub}`;
          } catch {
            return `refresh-ip:${req.ip}`;
          }
        },
      },
    },
    handler: async (req, reply) => {
      const body = refreshSchema.parse(req.body);
      const data = await authService.refreshTokens(app, body.refreshToken);
      return reply.send(ok(data));
    },
  });

  /**
   * Revokes the given refresh token. Public (the app may hold only an expired access token) and idempotent: always
   * `{ loggedOut: true }`. If a valid access token is also sent, the refresh token must belong to the same user.
   */
  app.post('/auth/logout', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    handler: async (req, reply) => {
      const body = logoutSchema.parse(req.body);
      let accessUser: { sub: string; typ: string } | undefined;
      if (req.headers.authorization) {
        try {
          await verifyRequestJwt(req);
          if (!req.user.jti) accessUser = { sub: req.user.sub, typ: req.user.typ };
        } catch {
          /* expired / invalid access token: logout still works on the refresh token alone */
        }
      }
      return reply.send(ok(await authService.logout(app, body.refreshToken, accessUser)));
    },
  });

  /**
   * Admin panel sign-out: revokes this admin token server-side until it expires (RevokedToken, jti).
   * Needs a valid, unexpired admin bearer token, but not an un-revoked one, so a repeat call is still 204 (idempotent).
   * Body is ignored: no body, `{}` or an empty body with `Content-Type: application/json` are all accepted.
   */
  await app.register(async (scope) => {
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 1024 }, (_req, _body, done) => done(null, undefined));
    scope.post('/admin/auth/logout', {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      preHandler: async (req) => {
        await verifyRequestJwt(req);
        if (isRefreshToken(req.user) || req.user.typ !== 'admin') {
          throw new AppError('UNAUTHORIZED', 'Invalid or missing token', 401);
        }
      },
      handler: async (req, reply) => {
        // Legacy admin tokens without a jti cannot be revoked individually; they expire within JWT_ADMIN_TTL (8 h).
        if (await revokeAdminToken(req.user)) disconnectAdminToken(app, req.user.jti!);
        return reply.code(204).send();
      },
    });
  });

  app.post('/admin/login', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    handler: async (req, reply) => {
      const body = adminLoginSchema.parse(req.body);
      const data = await authService.adminLogin(app, body.email, body.password, req.ip);
      return reply.send(ok(data));
    },
  });
}
