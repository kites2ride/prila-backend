import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { env, loadEnv, resetEnvCache } from '../src/config/env.js';
import { RefreshToken } from '../src/modules/auth/model.js';
import { AdminLoginAttempt, lockoutKey } from '../src/modules/auth/adminLockout.js';
import { readSharedRide } from '../src/modules/share/service.js';
import { RideQuote } from '../src/modules/rides/model.js';
import { City, FareRule } from '../src/modules/app/model.js';
import { app, setupTestApp } from './helpers.js';

setupTestApp();

const JWT = 'test-jwt-secret-key-32chars!!';
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
/** Hand-made token, so we can set any header / claims. */
function forge(payload: Record<string, unknown>, alg: 'HS256' | 'HS384' = 'HS256', secret = JWT) {
  const body = `${b64({ alg, typ: 'JWT' })}.${b64({ iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600, ...payload })}`;
  const sig = createHmac(alg === 'HS256' ? 'sha256' : 'sha384', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}
const decodePart = (t: string, i: number) => JSON.parse(Buffer.from(t.split('.')[i]!, 'base64url').toString());

/** Each call comes from a fresh client IP (loopback proxies are trusted) so the per-IP rate limits never interfere. */
let ipSeq = 0;
const fresh = () => ({ 'x-forwarded-for': `10.9.${Math.floor(++ipSeq / 250)}.${(ipSeq % 250) + 1}` });

async function otpLogin(phone: string, which: 'customer' | 'pilot' = 'customer') {
  const otp = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/request', headers: fresh(), payload: { phone, app: which } });
  const v = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/otp/verify',
    headers: fresh(),
    payload: { phone, app: which, code: otp.json().data.debugCode },
  });
  return v.json().data as { accessToken: string; refreshToken: string; userId: string };
}
const refresh = (refreshToken: string) =>
  app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken } });
const adminLogin = (email: string, password: string, headers = fresh()) =>
  app.inject({ method: 'POST', url: '/api/v1/admin/login', headers, payload: { email, password } });

function setAdmins(map: Record<string, string>) {
  resetEnvCache();
  loadEnv({
    NODE_ENV: 'test',
    MONGODB_URI: 'mongodb://127.0.0.1/unused',
    JWT_SECRET: JWT,
    ADMIN_LOGINS: JSON.stringify(map),
    ALLOW_OTP_DEBUG: 'true',
    OTP_RESEND_COOLDOWN_SEC: '0', // suites log the same phone in repeatedly; tests/otp-sms.test.ts covers the cooldown
    OTP_IP_MAX_PER_HOUR: '100000',
    PAYOUT_ENC_KEY: Buffer.alloc(32, 7).toString('base64'),
    LOG_LEVEL: 'silent',
    R2_ACCOUNT_ID: '',
    R2_BUCKET: '',
    SMS_PROVIDER: 'console', // a local .env with live MSG91 keys must not leak into tests
    MSG91_AUTH_KEY: '',
    MSG91_TEMPLATE_ID: '',
  });
}

beforeEach(async () => {
  await AdminLoginAttempt.deleteMany({});
  setAdmins({ 'ops@prila.local': 'adminpass' });
});

describe('JWT hygiene', () => {
  it('signs HS256 with iss and a per-type aud', async () => {
    const rider = await otpLogin('9300000001');
    expect(decodePart(rider.accessToken, 0).alg).toBe('HS256');
    expect(decodePart(rider.accessToken, 1)).toMatchObject({ iss: 'prila-api', aud: 'prila-rider', typ: 'access' });
    expect(decodePart(rider.refreshToken, 1)).toMatchObject({ iss: 'prila-api', aud: 'prila-rider' });
    const pilot = await otpLogin('9300000002', 'pilot');
    expect(decodePart(pilot.accessToken, 1).aud).toBe('prila-pilot');
    const adm = await adminLogin('ops@prila.local', 'adminpass');
    expect(decodePart(adm.json().data.accessToken, 1)).toMatchObject({ iss: 'prila-api', aud: 'prila-admin' });
  });

  it('rejects wrong iss, wrong aud and non-HS256 algorithms; accepts a correct forged one', async () => {
    const rider = await otpLogin('9300000003');
    const call = (t: string) => app.inject({ method: 'GET', url: '/api/v1/rider/me', headers: { authorization: `Bearer ${t}` } });
    const good = { sub: rider.userId, typ: 'access', iss: 'prila-api', aud: 'prila-rider' };
    expect((await call(forge(good))).statusCode).toBe(200);
    expect((await call(forge({ ...good, iss: 'evil' }))).statusCode).toBe(401);
    expect((await call(forge({ ...good, aud: 'prila-pilot' }))).statusCode).toBe(401);
    expect((await call(forge(good, 'HS384'))).statusCode).toBe(401);
    expect((await call(`${b64({ alg: 'none', typ: 'JWT' })}.${b64(good)}.`)).statusCode).toBe(401);
  });
});

describe('dedicated token secrets', () => {
  it('share links signed with JWT_SECRET are rejected', async () => {
    const body = `65f000000000000000000009.${Math.floor(Date.now() / 1000) + 600}`;
    const forged = `${body}.${createHmac('sha256', JWT).update(body).digest('base64url')}`;
    await expect(readSharedRide(forged)).rejects.toMatchObject({ code: 'SHARE_INVALID' });
    expect(env().SHARE_TOKEN_SECRET).not.toBe(JWT);
    expect(env().QUOTE_TOKEN_SECRET).not.toBe(JWT);
  });

  it('a quote signed with JWT_SECRET cannot be booked', async () => {
    const rider = await otpLogin('9300000004');
    const city = await City.findOne();
    await FareRule.findOneAndUpdate(
      { cityId: city!._id, serviceType: 'bike' },
      {
        cityId: city!._id, serviceType: 'bike', version: 1, baseFarePaise: 2000, perKmPaise: 800, perMinutePaise: 100,
        minimumFarePaise: 3000, nightMultiplier: 1, surgeMultiplier: 1, waitingPerMinutePaise: 0, cancellationFeePaise: 2000,
        platformFeePaise: 500,
      },
      { upsert: true },
    );
    const est = await app.inject({
      method: 'POST',
      url: '/api/v1/rides/estimate',
      headers: { authorization: `Bearer ${rider.accessToken}` },
      payload: {
        serviceType: 'bike',
        cityId: String(city!._id),
        pickup: { lat: 17.9689, lng: 79.5941, name: 'A' },
        drop: { lat: 17.99, lng: 79.61, name: 'B' },
      },
    });
    expect(est.statusCode).toBe(200);
    const quoteId = est.json().data.quoteId as string;
    const q = await RideQuote.findOne({ quoteId });
    const forged = createHmac('sha256', JWT)
      .update(`${quoteId}:${rider.userId}:${q!.fare?.totalPaise}:${q!.expiresAt.toISOString()}`)
      .digest('hex');
    await RideQuote.updateOne({ quoteId }, { $set: { signature: forged } });
    const book = await app.inject({
      method: 'POST',
      url: '/api/v1/rides',
      headers: { authorization: `Bearer ${rider.accessToken}` },
      payload: { quoteId, idempotencyKey: 'idem-forged-1', paymentMethod: 'cash' },
    });
    expect(book.statusCode).toBe(400);
    expect(book.json().error.code).toBe('QUOTE_INVALID');
  });
});

describe('refresh reuse detection + logout', () => {
  it('replaying a rotated refresh token revokes the whole session family', async () => {
    const t1 = await otpLogin('9300000005');
    const r2 = await refresh(t1.refreshToken);
    expect(r2.statusCode).toBe(200);
    const t2 = r2.json().data.refreshToken as string;
    // Replay straight away (the answer was lost on a weak network): the same successor again, never a second one.
    const again = await refresh(t1.refreshToken);
    expect(again.statusCode).toBe(200);
    expect(decodePart(again.json().data.refreshToken as string, 1).jti).toBe(decodePart(t2, 1).jti);
    const r3 = await refresh(t2);
    expect(r3.statusCode).toBe(200);
    // The successor is in use now: another replay inside the grace gets nothing, but the session survives.
    expect((await refresh(t1.refreshToken)).statusCode).toBe(401);
    const t3 = r3.json().data.refreshToken as string;
    // Replay after the grace window: theft assumed, every live refresh token of the user dies.
    const jti1 = decodePart(t1.refreshToken, 1).jti as string;
    await RefreshToken.updateOne({ jti: jti1 }, { $set: { revokedAt: new Date(Date.now() - 60_000) } });
    expect((await refresh(t1.refreshToken)).statusCode).toBe(401);
    expect((await refresh(t3)).statusCode).toBe(401);
    const fam = await RefreshToken.find({ userId: t1.userId }).lean();
    expect(new Set(fam.map((f) => f.familyId)).size).toBe(1);
    expect(fam.every((f) => f.revokedAt)).toBe(true);
  });

  it('POST /auth/logout revokes the refresh token and is idempotent', async () => {
    const t = await otpLogin('9300000006');
    const out = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', payload: { refreshToken: t.refreshToken } });
    expect(out.statusCode).toBe(200);
    expect(out.json().data).toEqual({ loggedOut: true });
    expect((await refresh(t.refreshToken)).statusCode).toBe(401);
    const again = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', payload: { refreshToken: t.refreshToken } });
    expect(again.statusCode).toBe(200);
    const junk = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', payload: { refreshToken: 'x'.repeat(30) } });
    expect(junk.statusCode).toBe(200);
  });

  it("logout with someone else's access token does not revoke the refresh token", async () => {
    const a = await otpLogin('9300000007');
    const b = await otpLogin('9300000008');
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { authorization: `Bearer ${b.accessToken}` },
      payload: { refreshToken: a.refreshToken },
    });
    expect((await refresh(a.refreshToken)).statusCode).toBe(200);
  });
});

describe('admin lockout + live allow-list', () => {
  it('a success resets the failure count for that email + IP', async () => {
    const ip = fresh();
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 4; i++) expect((await adminLogin('ops@prila.local', 'wrong-pass', ip)).statusCode).toBe(401);
      expect((await adminLogin('ops@prila.local', 'adminpass', ip)).statusCode).toBe(200);
    }
  });

  it('locks an email + IP for 15 min after 5 failures, even with the right password', async () => {
    const ip = fresh();
    for (let i = 0; i < 5; i++) expect((await adminLogin('ops@prila.local', 'wrong-pass', ip)).statusCode).toBe(401);
    const locked = await adminLogin('ops@prila.local', 'adminpass', ip);
    expect(locked.statusCode).toBe(429);
    expect(locked.json().error.code).toBe('ADMIN_LOCKED');
    const key = lockoutKey('ops@prila.local', ip['x-forwarded-for']);
    const row = await AdminLoginAttempt.findOne({ email: key }).lean();
    expect(row!.lockedUntil!.getTime() - Date.now()).toBeGreaterThan(14 * 60_000);
    // after the lock expires the admin can log in again
    await AdminLoginAttempt.updateOne({ email: key }, { $set: { lockedUntil: new Date(Date.now() - 1000) } });
    expect((await adminLogin('ops@prila.local', 'adminpass', ip)).statusCode).toBe(200);
  });

  it("one IP's failures never lock the same admin out elsewhere (unique index really built)", async () => {
    await AdminLoginAttempt.init();
    const indexes = await AdminLoginAttempt.collection.indexes();
    expect(indexes.find((i) => JSON.stringify(i.key) === '{"email":1}')?.unique).toBe(true);
    // A lock written by the old email-only code: must not lock anybody now.
    await AdminLoginAttempt.create({
      email: 'ops@prila.local', failures: 5, windowStart: new Date(), lockedUntil: new Date(Date.now() + 600_000), expiresAt: new Date(Date.now() + 600_000),
    });
    const [a, b, c] = [fresh(), fresh(), fresh()];
    for (let i = 0; i < 5; i++) expect((await adminLogin('ops@prila.local', 'wrong-pass', a)).statusCode).toBe(401);
    expect((await adminLogin('ops@prila.local', 'wrong-pass', b)).statusCode).toBe(401); // a second row for one email
    expect((await adminLogin('ops@prila.local', 'wrong-pass', c)).statusCode).toBe(401);
    expect(await AdminLoginAttempt.countDocuments({ email: /\|ops@prila\.local$/ })).toBe(3);
    expect((await adminLogin('ops@prila.local', 'adminpass', b)).statusCode).toBe(200);
    // The success cleared only its own row: A is still locked, C keeps its count.
    expect((await adminLogin('ops@prila.local', 'adminpass', a)).json().error.code).toBe('ADMIN_LOCKED');
    expect(await AdminLoginAttempt.countDocuments({ email: /\|ops@prila\.local$/ })).toBe(2);
  });

  it('a public client cannot dodge its lock by sending X-Forwarded-For', async () => {
    const attempt = (i: number, password: string) =>
      app.inject({
        method: 'POST', url: '/api/v1/admin/login', remoteAddress: '203.0.113.77',
        headers: { 'x-forwarded-for': `198.51.100.${i}` }, payload: { email: 'ops@prila.local', password },
      });
    for (let i = 1; i <= 5; i++) expect((await attempt(i, 'wrong-pass')).statusCode).toBe(401);
    expect((await attempt(6, 'adminpass')).json().error.code).toBe('ADMIN_LOCKED');
  });

  it('the key groups IPv6 per /64 and unwraps mapped IPv4, like the rate limiter', () => {
    const key = (ip: string) => lockoutKey(' Ops@Prila.local ', ip);
    expect(key('2001:db8:1:2::1')).toBe(key('2001:db8:1:2:ffff::9'));
    expect(key('2001:db8:1:2::1')).not.toBe(key('2001:db8:1:3::1'));
    expect(key('::ffff:203.0.113.5')).toBe('203.0.113.5|ops@prila.local');
  });

  it('also locks unknown emails (no enumeration) with the same response', async () => {
    const ip = fresh();
    for (let i = 0; i < 5; i++) expect((await adminLogin('ghost@prila.local', 'whatever-pass', ip)).statusCode).toBe(401);
    const ghost = await adminLogin('ghost@prila.local', 'whatever-pass', ip);
    expect(ghost.statusCode).toBe(429);
    expect(ghost.json().error.code).toBe('ADMIN_LOCKED');
    expect((await adminLogin('GHOST@prila.local', 'whatever-pass', ip)).statusCode).toBe(429); // case-insensitive key
  });

  it('a removed admin is rejected on the very next request', async () => {
    setAdmins({ 'ops@prila.local': 'adminpass', 'two@prila.local': 'adminpass2' });
    const token = (await adminLogin('two@prila.local', 'adminpass2')).json().data.accessToken as string;
    const call = () => app.inject({ method: 'GET', url: '/api/v1/admin/riders', headers: { authorization: `Bearer ${token}` } });
    expect((await call()).statusCode).toBe(200);
    setAdmins({ 'ops@prila.local': 'adminpass' });
    expect((await call()).statusCode).toBe(401);
    const presign = await app.inject({
      method: 'POST',
      url: '/api/v1/uploads/presign',
      headers: { authorization: `Bearer ${token}` },
      payload: { folder: 'banners', contentType: 'image/png' },
    });
    expect(presign.statusCode).toBe(401);
  });
});

describe('ObjectId params', () => {
  it('malformed ids are 400 VALIDATION_ERROR, not 500', async () => {
    const token = (await adminLogin('ops@prila.local', 'adminpass')).json().data.accessToken as string;
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/customers/not-an-id/rides',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('non-ObjectId params (e.g. config key) are not affected', async () => {
    const token = (await adminLogin('ops@prila.local', 'adminpass')).json().data.accessToken as string;
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/config/matching',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).not.toBe(400);
  });
});
