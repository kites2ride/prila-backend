import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ok } from '../../lib/envelope.js';
import { AppError } from '../../lib/errors.js';
import { authenticateAdmin, authenticateAppUser } from '../../plugins/auth.js';
import type { SosStatus } from './model.js';
import * as svc from './service.js';

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');

/** Legacy `POST /sos` body (rider app builds before the live pipeline). */
const legacySchema = z.object({
  rideId: objectId.optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
  note: z.string().max(500).optional(),
  emergencyContact: z.unknown().optional(),
});

const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);
const accuracyMeters = z.number().min(0).max(100_000).optional();

// emergencyContact is validated leniently in the service: a bad contact is dropped, never a reason to fail an SOS.
const triggerSchema = z.object({ rideId: objectId.optional(), lat, lng, accuracyMeters, emergencyContact: z.unknown().optional() });
const pingSchema = z.object({ lat, lng, accuracyMeters });

/** Accepts the current statuses and the legacy lowercase ones the older admin page still sends. */
const statusFilter = z
  .string()
  .transform((v) => v.trim().toLowerCase())
  .pipe(z.enum(['open', 'acknowledged', 'ack', 'resolved', 'closed']))
  .transform((v): SosStatus => (v === 'open' ? 'OPEN' : v === 'acknowledged' || v === 'ack' ? 'ACKNOWLEDGED' : 'RESOLVED'));

const reviewSchema = z.object({
  status: z.enum(['ACKNOWLEDGED', 'RESOLVED']),
  note: z.string().trim().max(1000).optional(),
});

/**
 * SOS is never limited by IP: thousands of phones share one mobile-carrier IP (CGNAT), so somebody else's traffic could
 * block an emergency. This replaces the global per-IP limit on the route and counts per signed-in account instead
 * (`hook: 'preHandler'` = after auth). The open-alert dedupe in the service covers repeat taps.
 */
const perUser = (max: number) => ({
  rateLimit: {
    max,
    timeWindow: '1 minute',
    hook: 'preHandler' as const,
    keyGenerator: (req: FastifyRequest) => `sos:${req.user.typ}:${req.user.sub}`,
  },
});

export async function sosRoutes(app: FastifyInstance) {
  // Legacy rider SOS (kept working for older app builds; no current app calls it). Creates the same alert record as
  // /sos/trigger, with the same per-user limit and the same open-alert dedupe (a repeat call reuses the open alert).
  app.post('/sos', { preHandler: authenticateAppUser, config: perUser(20) }, async (req, reply) => {
    // Pilots use POST /sos/trigger; say so clearly instead of a generic token error.
    if (req.user.typ !== 'access') {
      throw new AppError('SOS_TRIGGER_REQUIRED', 'Pilots must use POST /sos/trigger', 403);
    }
    const body = legacySchema.parse(req.body ?? {});
    const doc = await svc.legacyRiderSos(app, req.user.sub, body);
    return reply.send(ok({ id: String(doc._id), status: svc.normalizeStatus(doc.status) }));
  });

  // Live SOS: rider or pilot. A double tap reuses the open alert.
  app.post('/sos/trigger', {
    preHandler: authenticateAppUser,
    config: perUser(20),
    handler: async (req, reply) => {
      const body = triggerSchema.parse(req.body ?? {});
      const { created, alert } = await svc.triggerSos(app, req.user as { sub: string; typ: 'access' | 'pilot' }, body);
      return reply.code(created ? 201 : 200).send(ok(alert));
    },
  });

  app.patch('/sos/:id/location', {
    preHandler: authenticateAppUser,
    // One ping per 15 s is expected; leave headroom for retries.
    config: perUser(60),
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = pingSchema.parse(req.body ?? {});
      return reply.send(ok(await svc.recordPing(app, id, req.user.sub, body)));
    },
  });

  app.get('/admin/sos', { preHandler: authenticateAdmin, config: perUser(300) }, async (req, reply) => {
    const q = z
      .object({
        page: z.coerce.number().int().positive().default(1),
        limit: z.coerce.number().int().positive().max(50).default(50),
        status: statusFilter.optional(),
      })
      .parse(req.query);
    return reply.send(ok(await svc.listSos(q)));
  });

  app.get('/admin/sos/:id', { preHandler: authenticateAdmin, config: perUser(300) }, async (req, reply) =>
    reply.send(ok(await svc.getSos((req.params as { id: string }).id))),
  );

  app.patch('/admin/sos/:id', { preHandler: authenticateAdmin, config: perUser(300) }, async (req, reply) => {
    const body = reviewSchema.parse(req.body ?? {});
    return reply.send(ok(await svc.reviewSos(app, req.user.sub, (req.params as { id: string }).id, body)));
  });

  // Legacy acknowledge endpoint used by the older admin page.
  app.post('/admin/sos/:id/ack', { preHandler: authenticateAdmin, config: perUser(300) }, async (req, reply) => {
    const alert = await svc.reviewSos(app, req.user.sub, (req.params as { id: string }).id, { status: 'ACKNOWLEDGED' });
    return reply.send(ok({ id: alert.id, status: alert.status }));
  });
}
