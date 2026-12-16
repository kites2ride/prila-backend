import type { FastifyInstance } from 'fastify';
import mongoose from 'mongoose';
import { ok } from '../../lib/envelope.js';
import { locationStore } from '../dispatch/locationStore.js';

export async function healthRoutes(app: FastifyInstance) {
  app.get('/health', async (_req, reply) => {
    const db = mongoose.connection.readyState === 1 ? 'up' : 'down';
    return reply.send(
      ok({
        status: db === 'up' ? 'ok' : 'degraded',
        db,
        uptimeSec: Math.floor(process.uptime()),
        // Live connection / tracking gauges (0 when sockets are not attached, e.g. in tests).
        pilotSockets: app.io?.of('/pilot').sockets.size ?? 0,
        riderSockets: app.io?.of('/rider').sockets.size ?? 0,
        trackedPilots: locationStore.size(),
      }),
    );
  });
}
