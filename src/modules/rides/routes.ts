import type { FastifyInstance } from 'fastify';
import { ok } from '../../lib/envelope.js';
import { authenticateAdmin, authenticatePilot, authenticateRider } from '../../plugins/auth.js';
import {
  acceptSchema,
  bookSchema,
  cancelSchema,
  riderCancelSchema,
  completeSchema,
  estimateSchema,
  locationSchema,
  pilotOnlineSchema,
  placesSuggestSchema,
  rateSchema,
  skipSchema,
  startSchema,
  pilotCancelSchema,
  resolvePaymentIssueSchema,
  waiveCancelFeeSchema,
  boostSchema,
  arrivedSchema,
} from './schemas.js';
import * as rideService from './service.js';
import { waiveCancelFee } from './cancelDues.js';
import { assertNotInMaintenance } from '../app/maintenance.js';
import { pageSchema } from '../admin/schemas.js';
import { Pilot } from '../auth/model.js';

export async function rideRoutes(app: FastifyInstance) {
  app.get('/places/suggest', { preHandler: authenticateRider }, async (req, reply) => {
    const q = placesSuggestSchema.parse(req.query);
    // Server-side stub — swap for Google/Ola Places proxy later (key stays server-side).
    const items = [
      {
        id: 'stub-1',
        name: q.q,
        address: `${q.q}, Warangal`,
        lat: 17.9689,
        lng: 79.5941,
      },
      {
        id: 'stub-2',
        name: `${q.q} Cross Roads`,
        address: `${q.q} Cross Roads, Warangal`,
        lat: 17.975,
        lng: 79.6,
      },
    ];
    return reply.send(ok({ items }));
  });

  app.post('/rides/estimate', { preHandler: authenticateRider }, async (req, reply) => {
    const body = estimateSchema.parse(req.body);
    await assertNotInMaintenance(); // no new bookings during maintenance: do not quote (or spend Maps calls) either
    rideService.assertPaymentMethodAvailable(body.paymentMethod);
    const data = await rideService.estimate(req.user.sub, body);
    return reply.send(ok(data));
  });

  app.post('/rides', { preHandler: authenticateRider }, async (req, reply) => {
    const body = bookSchema.parse(req.body);
    const data = await rideService.book(app, req.user.sub, body);
    return reply.send(ok(data));
  });

  app.get('/rides/active', { preHandler: authenticateRider }, async (req, reply) => {
    const ride = await rideService.latestRide(
      { riderId: req.user.sub, status: { $in: ['requested', 'searching', 'pilot_assigned', 'pilot_arriving', 'pilot_arrived', 'in_progress'] } },
      'rider',
    );
    return reply.send(ok({ ride: ride ? { ...ride, pilot: await rideService.pilotCardFor(ride) } : null }));
  });

  app.get('/rides', { preHandler: authenticateRider }, async (req, reply) => {
    const q = pageSchema.parse(req.query);
    const data = await rideService.riderRideHistory(req.user.sub, q.page, q.limit);
    return reply.send(ok(data));
  });

  app.get('/rides/:id', { preHandler: authenticateRider }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const data = await rideService.riderRideView(id, req.user.sub);
    return reply.send(ok(data));
  });

  app.post('/rides/:id/boost', { preHandler: authenticateRider }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = boostSchema.parse(req.body);
    const data = await rideService.boostRide(app, req.user.sub, id, body.boostPaise);
    return reply.send(ok(data));
  });

  app.post('/rides/:id/cancel', { preHandler: authenticateRider }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = riderCancelSchema.parse(req.body);
    const data = await rideService.riderCancel(app, req.user.sub, id, body);
    return reply.send(ok(data));
  });

  app.post('/rides/:id/rate', { preHandler: authenticateRider }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = rateSchema.parse(req.body);
    const data = await rideService.rate(app, { id: req.user.sub, role: 'rider' }, id, body.rating, body.tags);
    return reply.send(ok(data));
  });

  // Pilot
  /** Online toggle. `online: false` withdraws the pilot's open offers; during a live ride: 409 ACTIVE_RIDE, nothing changes. */
  app.post('/pilot/online', { preHandler: authenticatePilot }, async (req, reply) => {
    const body = pilotOnlineSchema.parse(req.body);
    const data = await rideService.setPilotOnline(
      app,
      req.user.sub,
      body.online,
      { lat: body.lat, lng: body.lng },
      { isMocked: body.isMocked, accuracyM: body.accuracyM ?? body.accuracy, recordedAt: body.recordedAt },
    );
    return reply.send(ok(data));
  });

  app.post('/pilot/location', { preHandler: authenticatePilot }, async (req, reply) => {
    const body = locationSchema.parse(req.body);
    const data = await rideService.updatePilotLocation(app, req.user.sub, {
      ...body,
      accuracyM: body.accuracyM ?? body.accuracy,
      headingDeg: body.headingDeg ?? (body.heading != null ? ((body.heading % 360) + 360) % 360 : undefined),
    });
    return reply.send(ok(data));
  });

  app.get('/pilot/rides/offers', { preHandler: authenticatePilot }, async (req, reply) => {
    const data = await rideService.listPilotOffers(req.user.sub);
    return reply.send(ok(data));
  });

  app.get('/pilot/rides/active', { preHandler: authenticatePilot }, async (req, reply) => {
    const [ride, me] = await Promise.all([
      rideService.latestRide(
        {
          pilotId: req.user.sub,
          status: { $in: ['pilot_assigned', 'pilot_arriving', 'pilot_arrived', 'in_progress'] },
        },
        'pilot',
      ),
      // `online` = server-side online state, so the pilot app can restore its toggle after a restart.
      Pilot.findById(req.user.sub).select('online').lean(),
    ]);
    return reply.send(ok({ ride, online: me?.online === true }));
  });

  app.get('/pilot/rides', { preHandler: authenticatePilot }, async (req, reply) => {
    const q = pageSchema.parse(req.query);
    const data = await rideService.listRides({ pilotId: req.user.sub }, q.page, q.limit, 'pilot');
    return reply.send(ok(data));
  });

  app.get('/pilot/rides/:id', { preHandler: authenticatePilot }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const data = await rideService.getRide(id, { id: req.user.sub, role: 'pilot' });
    return reply.send(ok(data));
  });

  app.post('/pilot/rides/:id/accept', { preHandler: authenticatePilot }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = acceptSchema.parse(req.body);
    const data = await rideService.accept(app, req.user.sub, id, body.idempotencyKey);
    return reply.send(ok(data));
  });

  app.post('/pilot/rides/:id/skip', { preHandler: authenticatePilot }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    skipSchema.parse(req.body ?? {});
    const data = await rideService.skip(app, req.user.sub, id);
    return reply.send(ok(data));
  });

  // Own scope: an empty body with content-type application/json is treated as {} instead of a 400.
  await app.register(async (sub) => {
    sub.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
      const text = String(body ?? '').trim();
      if (!text) return done(null, {});
      try {
        done(null, JSON.parse(text));
      } catch {
        const err = new Error('Invalid JSON body') as Error & { statusCode: number };
        err.statusCode = 400;
        done(err, undefined);
      }
    });
    sub.post('/pilot/rides/:id/arrived', { preHandler: authenticatePilot }, async (req, reply) => {
      const id = (req.params as { id: string }).id;
      const body = arrivedSchema.parse(req.body ?? {});
      const data = await rideService.arrived(app, req.user.sub, id, body.lat != null && body.lng != null ? { lat: body.lat, lng: body.lng } : undefined);
      return reply.send(ok(data));
    });
  });

  app.post('/pilot/rides/:id/start', { preHandler: authenticatePilot }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = startSchema.parse(req.body);
    const data = await rideService.start(app, req.user.sub, id, body.otp, body.cashCollected);
    return reply.send(ok(data));
  });

  app.post('/pilot/rides/:id/complete', { preHandler: authenticatePilot }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = completeSchema.parse(req.body);
    const data = await rideService.complete(app, req.user.sub, id, body.collectedCash, body.notCollectedReason);
    return reply.send(ok(data));
  });

  /** Pilot cancels after accepting → the rider gets another pilot automatically. */
  app.post('/pilot/rides/:id/cancel', { preHandler: authenticatePilot }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = pilotCancelSchema.parse(req.body);
    const data = await rideService.pilotCancel(app, req.user.sub, id, body.reasonCode, body.reasonText);
    return reply.send(ok(data));
  });

  /** Parcel: the sender's number so the pilot can call (e.g. receiver refuses to pay). */
  app.get('/pilot/rides/:id/sender-contact', { preHandler: authenticatePilot }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    return reply.send(ok(await rideService.senderContact(req.user.sub, id)));
  });

  /** Passenger ride: the rider's number, before the trip starts only. */
  app.get('/pilot/rides/:id/rider-contact', { preHandler: authenticatePilot }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    return reply.send(ok(await rideService.riderContact(req.user.sub, id)));
  });

  app.post('/pilot/rides/:id/rate', { preHandler: authenticatePilot }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = rateSchema.parse(req.body);
    const data = await rideService.rate(app, { id: req.user.sub, role: 'pilot' }, id, body.rating, body.tags);
    return reply.send(ok(data));
  });

  // Admin
  app.get('/admin/rides', { preHandler: authenticateAdmin }, async (req, reply) => {
    const q = pageSchema.parse(req.query);
    const status = (req.query as { status?: string }).status;
    const filter = status ? { status } : {};
    const data = await rideService.listRides(filter, q.page, q.limit, 'admin');
    return reply.send(ok(data));
  });

  /** Cash not collected (e.g. parcel receiver refused) — ops follow up with the sender. */
  app.get('/admin/rides/payment-issues', { preHandler: authenticateAdmin }, async (req, reply) => {
    const q = pageSchema.parse(req.query);
    const open = (req.query as { state?: string }).state !== 'resolved';
    return reply.send(ok(await rideService.listPaymentIssues(open, q.page, q.limit)));
  });

  app.post('/admin/rides/:id/payment-issue/resolve', { preHandler: authenticateAdmin }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = resolvePaymentIssueSchema.parse(req.body);
    return reply.send(ok(await rideService.resolvePaymentIssue(req.user.sub, id, body.note, body.outcome)));
  });

  /** Forgive a late-cancel fee that has not been collected yet. */
  app.post('/admin/rides/:id/cancel-fee/waive', { preHandler: authenticateAdmin }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    await waiveCancelFee(req.user.sub, id, waiveCancelFeeSchema.parse(req.body).note);
    return reply.send(ok(await rideService.getRideForAdmin(id, req.user.sub)));
  });

  app.get('/admin/rides/:id', { preHandler: authenticateAdmin }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const data = await rideService.getRideForAdmin(id, req.user.sub);
    return reply.send(ok(data));
  });

  app.post('/admin/rides/:id/cancel', { preHandler: authenticateAdmin }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const body = cancelSchema.parse(req.body);
    const data = await rideService.cancel(
      app,
      { id: req.user.sub, role: 'admin' },
      id,
      body.reasonCode,
      body.reasonText,
    );
    return reply.send(ok(data));
  });
}
