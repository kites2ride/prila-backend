import Fastify from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { ZodError } from 'zod';
import { env } from './config/env.js';
import { fail } from './lib/envelope.js';
import { AppError, isAppError } from './lib/errors.js';
import { LOG_REDACT, logSerializers } from './lib/logSafe.js';
import { globalRateLimitMax, rateLimitKey } from './lib/rateLimit.js';
import { authRoutes } from './modules/auth/routes.js';
import { appRoutes } from './modules/app/routes.js';
import { healthRoutes } from './modules/health/routes.js';
import { uploadRoutes } from './modules/uploads/routes.js';
import { adminRoutes } from './modules/admin/routes.js';
import { rideRoutes } from './modules/rides/routes.js';
import { dispatchRoutes } from './modules/dispatch/index.js';
import { ledgerRoutes } from './modules/ledger/routes.js';
import { analyticsRoutes } from './modules/analytics/routes.js';
import { pushRoutes } from './modules/push/routes.js';
import { reportRoutes } from './modules/reports/routes.js';
import { sosRoutes } from './modules/sos/routes.js';
import { shakthiRoutes } from './modules/shakthi/routes.js';
import { shareRoutes } from './modules/share/routes.js';
import { nudgeRoutes } from './modules/nudges/routes.js';
import { mapsRoutes } from './modules/maps/routes.js';
import { zoneRoutes } from './modules/zones/routes.js';
import { placesRoutes } from './modules/places/routes.js';
import { couponRoutes } from './modules/coupons/routes.js';
import { fraudRoutes } from './modules/fraud/routes.js';
import { kycRoutes } from './modules/kyc/routes.js';
import { referralRoutes } from './modules/referrals/routes.js';
import { serviceConfigRoutes } from './modules/services/routes.js';
import { adsRoutes } from './modules/ads/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { chatRoutes } from './modules/chat/routes.js';
import { clearDispatchTimers } from './modules/dispatch/batchOffer.js';
import { uploadsRoot } from './modules/ads/storage.js';
import fastifyStatic from '@fastify/static';
import { mkdirSync } from 'node:fs';
import { initFcm } from './modules/push/service.js';
import { registerJwt } from './plugins/auth.js';

export async function buildApp(opts?: { logger?: boolean }) {
  const e = env();
  const app = Fastify({
    logger:
      opts?.logger === false
        ? false
        : {
            level: e.LOG_LEVEL,
            redact: LOG_REDACT,
            serializers: logSerializers,
          },
    // Only the configured proxies may set the client IP (X-Forwarded-For); see TRUST_PROXY_IPS.
    trustProxy: e.TRUST_PROXY_IPS,
  });

  await app.register(helmet, { global: true });
  await app.register(cors, {
    origin: e.CORS_ORIGINS,
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });
  // Per account when signed in, per IP otherwise (see lib/rateLimit.ts): one carrier IP can hold hundreds of real users.
  await app.register(rateLimit, {
    global: true,
    max: globalRateLimitMax,
    timeWindow: '1 minute',
    keyGenerator: rateLimitKey(app),
    cache: 20_000, // counters kept (LRU): riders + pilots + anonymous IPs active within a minute
  });

  await registerJwt(app);

  // One shared guard for Mongo ids in the path: a malformed id is a client error (400), never a Mongoose CastError (500).
  // Route params that are NOT ObjectIds are listed explicitly; any other param named `id` / `*Id` must be a 24-hex id.
  const NON_OBJECT_ID_PARAMS = new Set(['docId', 'label', 'type', 'key', 'serviceKey', 'token']);
  app.addHook('preValidation', async (req) => {
    const params = req.params as Record<string, unknown> | undefined;
    if (!params) return;
    for (const [name, value] of Object.entries(params)) {
      if (NON_OBJECT_ID_PARAMS.has(name)) continue;
      if (name !== 'id' && !name.endsWith('Id')) continue;
      if (typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)) {
        throw new AppError('VALIDATION_ERROR', `Invalid ${name}`, 400);
      }
    }
  });

  // Locally stored ad creatives (when R2 is not configured). Immutable UUID names => long cache.
  mkdirSync(uploadsRoot(), { recursive: true });
  await app.register(fastifyStatic, {
    root: uploadsRoot(),
    prefix: '/uploads/',
    index: false,
    list: false,
    maxAge: '365d',
    immutable: true,
    setHeaders: (res) => res.header('Cross-Origin-Resource-Policy', 'cross-origin'),
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send(
        fail(
          'VALIDATION_ERROR',
          'Invalid request',
          err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        ),
      );
    }
    if (isAppError(err)) {
      return reply.status(err.statusCode).send(fail(err.code, err.message, err.details));
    }
    // Framework-level client errors (invalid JSON 400, unsupported media type 415, body too large 413,
    // rate limit 429, ...) keep their own 4xx status instead of being reported as a server error.
    const status = (err as { statusCode?: number }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      const code = status === 429 ? 'RATE_LIMITED' : status === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST';
      const msg =
        status === 429 ? 'Too many requests. Please slow down.' : status === 413 ? 'Request body is too large' : 'Invalid request';
      return reply.status(status).send(fail(code, msg));
    }
    req.log.error({ err }, 'unhandled error');
    const message =
      e.NODE_ENV === 'production'
        ? 'Internal server error'
        : err instanceof Error
          ? err.message
          : 'Internal server error';
    return reply.status(500).send(fail('INTERNAL_ERROR', message));
  });

  app.setNotFoundHandler((_req, reply) => {
    return reply.status(404).send(fail('NOT_FOUND', 'Route not found'));
  });

  await app.register(
    async (api) => {
      // Nothing from the API may be kept by a browser or proxy: most of it is personal. A public route that is safe to
      // cache sets its own Cache-Control and keeps it.
      api.addHook('onSend', async (_req, reply) => {
        if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
      });
      await api.register(healthRoutes);
      await api.register(authRoutes);
      await api.register(appRoutes);
      await api.register(uploadRoutes);
      await api.register(adminRoutes);
      await api.register(rideRoutes);
      await api.register(dispatchRoutes);
      await api.register(ledgerRoutes);
      await api.register(analyticsRoutes);
      await api.register(pushRoutes);
      await api.register(reportRoutes);
      await api.register(sosRoutes);
      await api.register(shakthiRoutes);
      await api.register(shareRoutes);
      await api.register(nudgeRoutes);
      await api.register(mapsRoutes);
      await api.register(zoneRoutes);
      await api.register(placesRoutes);
      await api.register(kycRoutes);
      await api.register(referralRoutes);
      await api.register(couponRoutes);
      await api.register(fraudRoutes);
      await api.register(serviceConfigRoutes);
      await api.register(adsRoutes);
      await api.register(supportRoutes);
      await api.register(chatRoutes);
    },
    { prefix: '/api/v1' },
  );
  app.addHook('onClose', async () => clearDispatchTimers());

  initFcm(app.log);

  return app;
}

export type AppInstance = Awaited<ReturnType<typeof buildApp>>;
