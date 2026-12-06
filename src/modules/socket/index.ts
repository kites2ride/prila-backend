import type { FastifyInstance } from 'fastify';
import { Server } from 'socket.io';
import { env } from '../../config/env.js';
import * as rideService from '../rides/service.js';
import { Ride } from '../rides/model.js';
import { assertAccountActive, isRefreshToken } from '../../plugins/auth.js';

export type PrilaSocketServer = Server;

export function attachSocket(app: FastifyInstance): Server {
  const io = new Server(app.server, {
    cors: { origin: env().CORS_ORIGINS, credentials: true },
    path: '/socket.io',
  });

  const authenticate = async (token: string | undefined) => {
    if (!token) throw new Error('missing token');
    const bare = token.startsWith('Bearer ') ? token.slice(7) : token;
    const user = app.jwt.verify<{ sub: string; typ: string; jti?: string }>(bare);
    if (isRefreshToken(user)) throw new Error('refresh token not accepted');
    return user;
  };

  for (const nspName of ['/rider', '/pilot'] as const) {
    const nsp = io.of(nspName);
    nsp.use(async (socket, next) => {
      try {
        const token =
          (socket.handshake.auth?.token as string | undefined) ??
          (socket.handshake.headers.authorization as string | undefined);
        const user = await authenticate(token);
        const expected = nspName === '/rider' ? 'access' : 'pilot';
        // Strictly the namespace's own role: an admin token must not impersonate a rider or a pilot.
        if (user.typ !== expected) {
          return next(new Error('forbidden'));
        }
        await assertAccountActive(expected, user.sub);
        socket.data.user = user;
        next();
      } catch {
        next(new Error('unauthorized'));
      }
    });

    nsp.on('connection', (socket) => {
      const user = socket.data.user as { sub: string; typ: string };
      app.log.info({ nsp: nspName, sub: user.sub }, 'socket connected');

      if (nspName === '/rider') {
        void socket.join(`rider:${user.sub}`);
      }

      // Only the ride's own rider (on /rider) or its assigned pilot (on /pilot) may listen to the ride room,
      // which carries the live pilot location.
      socket.on('join_ride', async (rideId: string) => {
        if (typeof rideId !== 'string' || !/^[a-f\d]{24}$/i.test(rideId)) return;
        try {
          const owner = nspName === '/rider' ? { riderId: user.sub } : { pilotId: user.sub };
          const mine = await Ride.exists({ _id: rideId, ...owner });
          if (mine) void socket.join(`ride:${rideId}`);
        } catch {
          /* ignore: no join on any error */
        }
      });

      if (nspName === '/pilot') {
        void socket.join(`pilot:${user.sub}`);
        const onLocation = (payload: unknown) => {
          void rideService.updatePilotLocation(app, user.sub, payload as {
            lat: number;
            lng: number;
            accuracyM?: number;
            headingDeg?: number;
            speedMps?: number;
            recordedAt?: string | number;
            isMocked?: boolean;
          }).then((res) => {
            socket.emit('location:ack', { ok: res.ok, reason: res.reason, at: Date.now() });
          });
        };
        socket.on('pilot:location', onLocation);
        socket.on('location', onLocation); // legacy alias

        socket.on('disconnect', () => {
          app.log.info({ nsp: nspName, sub: user.sub }, 'socket disconnected');
        });
      } else {
        socket.on('disconnect', () => {
          app.log.info({ nsp: nspName, sub: user.sub }, 'socket disconnected');
        });
      }
    });
  }

  // Fastify 5 forbids decorate after ready/listen; assign for Socket.io after server exists.
  Object.assign(app, { io });
  return io;
}

declare module 'fastify' {
  interface FastifyInstance {
    io: Server;
  }
}
