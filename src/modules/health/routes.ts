import type { FastifyInstance } from 'fastify';
import { pingDb } from '../../lib/db.js';
import { ok } from '../../lib/envelope.js';

export async function healthRoutes(app: FastifyInstance) {
  /** 200 only when MongoDB really answers; 503 with the same body otherwise, so the deploy check and monitors notice. */
  app.get('/health', async (_req, reply) => {
    const db = (await pingDb()) ? 'up' : 'down';
    return reply.status(db === 'up' ? 200 : 503).send(
      ok({
        status: db === 'up' ? 'ok' : 'degraded',
        db,
        uptimeSec: Math.floor(process.uptime()),
      }),
    );
  });
}
