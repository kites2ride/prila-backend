import { normalizeIP } from '@fastify/rate-limit';
import type { FastifyInstance, FastifyRequest } from 'fastify';

/** Requests per minute for one signed-in account. The apps poll at most ~75 a minute (pilot online + GPS). */
export const USER_MAX_PER_MIN = 300;
/** Requests per minute for one IP without a valid token. Generous: a mobile carrier puts many phones behind one IP (CGNAT). */
export const IP_MAX_PER_MIN = 1200;

/**
 * Credential routes always count per IP, even when a valid token is attached. Otherwise an attacker holding a few rider
 * accounts would get a fresh admin-login / OTP guessing budget from each of them.
 */
const CREDENTIAL_ROUTE = /^\/api\/v1\/(auth\/|admin\/login$)/;

/**
 * Global rate-limit key: the account when the bearer token is one we signed and is still valid, else the client IP
 * (IPv6 per /64). A forged or expired token falls back to the IP, so nobody can mint themselves new budgets.
 * Routes that set their own `max` without a `keyGenerator` use this key too.
 */
export function rateLimitKey(app: FastifyInstance) {
  return (req: FastifyRequest): string => {
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ') && !CREDENTIAL_ROUTE.test(req.routeOptions.url ?? '')) {
      try {
        const { typ, sub } = app.jwt.verify<{ typ: string; sub: string }>(auth.slice(7));
        return `user:${typ}:${sub}`;
      } catch {
        /* not a valid token: count per IP */
      }
    }
    return `ip:${normalizeIP(req.ip)}`;
  };
}

export const globalRateLimitMax = (_req: FastifyRequest, key: string): number =>
  key.startsWith('user:') ? USER_MAX_PER_MIN : IP_MAX_PER_MIN;
