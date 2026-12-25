import type { FastifyInstance } from 'fastify';
import { Server } from 'socket.io';
import { env } from '../../config/env.js';
import * as rideService from '../rides/service.js';
import { Ride } from '../rides/model.js';
import { ACTIVE_PILOT_STATUSES, ACTIVE_RIDER_STATUSES } from '../rides/stateMachine.js';
import { pendingOfferPayload } from '../dispatch/batchOffer.js';
import { assertAccountActive, assertAdminTokenActive, assertTokenClaims, isRefreshToken } from '../../plugins/auth.js';

import { ADMIN_ROOM } from './admin.js';

export type PrilaSocketServer = Server;

export function attachSocket(app: FastifyInstance): Server {
  const io = new Server(app.server, {
    cors: { origin: env().CORS_ORIGINS, credentials: true },
    path: '/socket.io',
    // Dead connections (phone in a tunnel / app killed) are noticed within ~20 s instead of the 45 s default.
    pingInterval: 10_000,
    pingTimeout: 10_000,
    // No connectionStateRecovery: it would let a reconnect skip the auth middleware, so a suspended pilot / removed admin
    // could keep a session alive. Every (re)connect now re-runs the JWT + account-active (+ admin allow-list) checks;
    // the apps already refetch state on connect (see the reconnect block below).
  });

  const authenticate = async (token: string | undefined) => {
    if (!token) throw new Error('missing token');
    const bare = token.startsWith('Bearer ') ? token.slice(7) : token;
    const user = app.jwt.verify<{ sub: string; typ: string; jti?: string; iss?: string; aud?: string | string[] }>(bare);
    assertTokenClaims(user);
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

      // Back on the ride room right away: a reconnecting app gets live updates without asking.
      void (async () => {
        try {
          const mine =
            nspName === '/rider'
              ? { riderId: user.sub, status: { $in: ACTIVE_RIDER_STATUSES } }
              : { pilotId: user.sub, status: { $in: ACTIVE_PILOT_STATUSES } };
          const active = await Ride.findOne(mine).sort({ createdAt: -1 }).select('_id').lean();
          if (active) await socket.join(`ride:${active._id}`);
          // A recovered session already gets the events it missed; only a fresh connect needs the offer again.
          if (nspName === '/pilot' && !socket.recovered) {
            const offer = await pendingOfferPayload(user.sub);
            if (offer) socket.emit('ride:offer', offer);
          }
        } catch (err) {
          app.log.warn({ err, nsp: nspName, sub: user.sub }, 'socket reconnect state failed');
        }
      })();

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
          void (async () => {
            try {
              const res = await rideService.updatePilotLocation(app, user.sub, payload as {
                lat: number;
                lng: number;
                accuracyM?: number;
                headingDeg?: number;
                speedMps?: number;
                recordedAt?: string | number;
                isMocked?: boolean;
              });
              socket.emit('location:ack', { ok: res.ok, reason: res.reason, at: Date.now() });
            } catch (err) {
              // A throwing handler must never become an unhandled rejection (it would take the process down).
              app.log.warn({ err, nsp: nspName, sub: user.sub }, 'pilot:location handler failed');
              socket.emit('location:ack', { ok: false, reason: 'error', at: Date.now() });
            }
          })();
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

  // Admin panel: receives ops alerts (admin:sos_alert, admin:sos_location_update). Admin token only, listen-only.
  const adminNsp = io.of('/admin');
  adminNsp.use(async (socket, next) => {
    try {
      const token =
        (socket.handshake.auth?.token as string | undefined) ??
        (socket.handshake.headers.authorization as string | undefined);
      const user = await authenticate(token);
      if (user.typ !== 'admin') return next(new Error('forbidden'));
      // Removed admins and logged-out (revoked jti) tokens cannot (re)connect.
      await assertAdminTokenActive(user);
      socket.data.user = user;
      next();
    } catch {
      next(new Error('unauthorized'));
    }
  });
  adminNsp.on('connection', (socket) => {
    void socket.join(ADMIN_ROOM);
  });

  // Fastify 5 forbids decorate after ready/listen; assign for Socket.io after server exists.
  Object.assign(app, { io });
  return io;
}

/** Force-disconnect every socket of one rider / pilot (e.g. on suspension). They cannot silently reconnect: the handshake re-checks status. */
export function disconnectUserSockets(io: Server, role: 'rider' | 'pilot', id: string): void {
  try {
    io.of(role === 'rider' ? '/rider' : '/pilot').in(`${role}:${id}`).disconnectSockets(true);
  } catch {
    /* best effort */
  }
}

/** Remove a pilot's sockets from the ride room (after reassignment / cancel) so they stop receiving that ride's live events. */
export function leaveRideRoom(io: Server, rideId: string, pilotId: string): void {
  try {
    io.of('/pilot').in(`pilot:${pilotId}`).socketsLeave(`ride:${rideId}`);
  } catch {
    /* best effort */
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    io: Server;
  }
}
