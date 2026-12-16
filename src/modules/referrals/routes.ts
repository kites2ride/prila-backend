import type { FastifyInstance } from 'fastify';
import { ok } from '../../lib/envelope.js';
import { authenticateAdmin, authenticatePilot, authenticateRider } from '../../plugins/auth.js';
import { applySchema, meQuerySchema, settingsUpdateSchema } from './schemas.js';
import * as settings from './settings.js';
import * as svc from './service.js';

const limit = (max: number) => ({ rateLimit: { max, timeWindow: '1 minute' } });

export async function referralRoutes(app: FastifyInstance) {
  // Scoped to this plugin: an empty body with content-type application/json (what some clients send on
  // POST /generate) is treated as {} instead of failing with 400 FST_ERR_CTP_EMPTY_JSON_BODY.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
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

  // Pre-login: both apps read the live referral rules (rewards in rupees).
  app.get('/public/referral-config', async (_req, reply) =>
    reply.header('Cache-Control', 'public, max-age=300').send(ok(await settings.getPublicReferralConfig())),
  );
  app.get('/admin/settings/referrals', { preHandler: authenticateAdmin }, async (_req, reply) =>
    reply.send(ok(await settings.getReferralSettings())),
  );
  app.put('/admin/settings/referrals', { preHandler: authenticateAdmin }, async (req, reply) =>
    reply.send(ok(await settings.updateReferralSettings(req.user.sub, settingsUpdateSchema.parse(req.body)))),
  );

  app.get('/pilot/profile', { preHandler: authenticatePilot }, async (req, reply) => reply.send(ok(await svc.getPilotProfile(req.user.sub))));
  app.get('/rider/wallet', { preHandler: authenticateRider }, async (req, reply) => reply.send(ok(await svc.getRiderWallet(req.user.sub))));

  // Pilot
  app.post('/pilot/referrals/generate', { preHandler: authenticatePilot, config: limit(20) }, async (req, reply) =>
    reply.send(ok(await svc.generateCode('PILOT', req.user.sub))),
  );
  app.get('/pilot/referrals/me', { preHandler: authenticatePilot }, async (req, reply) =>
    reply.send(ok(await svc.getMe('PILOT', req.user.sub, meQuerySchema.parse(req.query)))),
  );
  app.post('/pilot/referrals/apply', { preHandler: authenticatePilot, config: limit(10) }, async (req, reply) =>
    reply.send(ok(await svc.applyCode('PILOT', req.user.sub, applySchema.parse(req.body).referralCode))),
  );

  // Customer (rider)
  app.post('/rider/referrals/generate', { preHandler: authenticateRider, config: limit(20) }, async (req, reply) =>
    reply.send(ok(await svc.generateCode('CUSTOMER', req.user.sub))),
  );
  app.get('/rider/referrals/me', { preHandler: authenticateRider }, async (req, reply) =>
    reply.send(ok(await svc.getMe('CUSTOMER', req.user.sub, meQuerySchema.parse(req.query)))),
  );
  app.post('/rider/referrals/apply', { preHandler: authenticateRider, config: limit(10) }, async (req, reply) =>
    reply.send(ok(await svc.applyCode('CUSTOMER', req.user.sub, applySchema.parse(req.body).referralCode))),
  );
}
