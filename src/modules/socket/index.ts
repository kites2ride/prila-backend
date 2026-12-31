import type { FastifyInstance } from 'fastify';
import { Server, type Socket } from 'socket.io';
import { env } from '../../config/env.js';
import * as rideService from '../rides/service.js';
import { Ride } from '../rides/model.js';
import { ACTIVE_PILOT_STATUSES, ACTIVE_RIDER_STATUSES } from '../rides/stateMachine.js';
import { pendingOfferPayload } from '../dispatch/batchOffer.js';
import { assertAccountActive, assertAdminTokenActive, assertTokenClaims, isRefreshToken } from '../../plugins/auth.js';

import { ADMIN_ROOM } from './admin.js';

export type PrilaSocketServer = Server;

/** Longest delay setTimeout accepts; anything above it fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Drop a socket when its token expires (`expSec` = JWT `exp`). The handshake refuses the expired token afterwards. */
function disconnectAtExpiry(socket: Socket, expSec: number): void {
  let timer: NodeJS.Timeout | undefined;
  const check = () => {
    const left = expSec * 1000 - Date.now();
    if (left <= 0) {
      socket.disconnect(true);
      return;
    }
    timer = setTimeout(check, Math.min(left, MAX_TIMER_MS)); // a longer lifetime is waited out in steps
    timer.unref();
  };
  socket.on('disconnect', () => clearTimeout(timer));
  check();
}

/** The pilot app sends a ping every 3-5 s; this leaves plenty of room for bursts after a reconnect. */
const EVENTS_PER_WINDOW = 30;
const EVENT_WINDOW_MS = 10_000;
let eventWindowStart = 0;
const eventCounts = new Map<string, number>();

/** Messages of one account, over all its sockets. Above the limit they are dropped before any other work. */
function allowEvent(app: FastifyInstance, key: string): boolean {
  const now = Date.now();
  if (now - eventWindowStart >= EVENT_WINDOW_MS) {
    eventWindowStart = now;
    eventCounts.clear();
  }
  const n = (eventCounts.get(key) ?? 0) + 1;
  eventCounts.set(key, n);
  if (n === EVENTS_PER_WINDOW + 1) app.log.warn({ key }, 'socket messages over the limit: dropping');
  return n <= EVENTS_PER_WINDOW;
}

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
    const user = app.jwt.verify<{ sub: string; typ: string; jti?: string; iss?: string; aud?: string | string[]; exp?: number }>(bare);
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
      const user = socket.data.user as { sub: string; typ: string; exp?: number };
      // The connection lives as long as the access token it was opened with; the app connects again with a fresh one.
      if (user.exp) disconnectAtExpiry(socket, user.exp);
      if (!socket.connected) return; // the token ran out during the handshake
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
        if (!allowEvent(app, `${nspName}:${user.sub}`)) return;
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
          if (!allowEvent(app, `${nspName}:${user.sub}`)) return;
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
      // Every admin login token has an `exp`; one without it could never be timed out, so it gets no live SOS feed.
      if (typeof user.exp !== 'number') return next(new Error('unauthorized'));
      // Removed admins and logged-out (revoked jti) tokens cannot (re)connect.
      await assertAdminTokenActive(user);
      socket.data.user = user;
      next();
    } catch {
      next(new Error('unauthorized'));
    }
  });
  adminNsp.on('connection', (socket) => {
    disconnectAtExpiry(socket, (socket.data.user as { exp: number }).exp);
    if (!socket.connected) return; // the token ran out during the handshake
    void socket.join(ADMIN_ROOM);
  });

  // Fastify 5 forbids decorate after ready/listen; assign for Socket.io after server exists.
  Object.assign(app, { io });
  return io;
}

/** Force-disconnect every socket of one rider / pilot (suspension, logout, account deletion). They cannot silently reconnect: the handshake re-checks status. */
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
