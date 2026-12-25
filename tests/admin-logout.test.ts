import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { app, setupTestApp } from './helpers.js';
import { RevokedToken } from '../src/modules/auth/model.js';
import { attachSocket } from '../src/modules/socket/index.js';

setupTestApp();
// Runs before helpers' afterAll (hooks unwind in reverse): close the socket server so app.close() can finish.
afterAll(async () => {
  await app.io?.close();
});

async function adminLogin(): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    payload: { email: 'ops@prila.local', password: 'adminpass' },
  });
  expect(res.statusCode).toBe(200);
  return res.json().data.accessToken as string;
}

/** Same claims as a real login (POST /admin/login is rate limited to 10/min, so most tests mint directly). */
const mintAdmin = async (): Promise<string> => app.jwt.sign({ sub: 'ops@prila.local', typ: 'admin', jti: randomUUID() }, { expiresIn: '8h' });

const decode = (t: string) => JSON.parse(Buffer.from(t.split('.')[1]!, 'base64url').toString()) as Record<string, unknown>;
const overview = (t: string) =>
  app.inject({ method: 'GET', url: '/api/v1/admin/overview?from=2026-11-01&to=2026-11-11', headers: { authorization: `Bearer ${t}` } });
const logout = (t: string, extra: Record<string, unknown> = {}) =>
  app.inject({ method: 'POST', url: '/api/v1/admin/auth/logout', headers: { authorization: `Bearer ${t}` }, ...extra });

/** Minimal Socket.IO v4 client over raw WebSocket (socket.io-client is not a dependency). */
function connect(port: number, ns: string, token: string) {
  return new Promise<{ ws: WebSocket; connected: boolean; closed: Promise<void> }>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
    let onClose: () => void = () => {};
    const closed = new Promise<void>((r) => (onClose = r));
    const state = { ws, connected: false, closed };
    ws.on('message', (d) => {
      const m = d.toString();
      if (m === '2') ws.send('3');
      else if (m.startsWith('0')) ws.send(`40${ns},${JSON.stringify({ token })}`);
      else if (m.startsWith(`40${ns}`)) {
        state.connected = true;
        resolve(state);
      } else if (m.startsWith(`44${ns}`)) resolve(state);
      else if (m.startsWith(`41${ns}`)) onClose(); // server-side namespace disconnect
    });
    ws.on('close', () => onClose());
    ws.on('error', () => resolve(state));
    setTimeout(() => resolve(state), 3000);
  });
}

describe('admin server-side logout (#18)', () => {
  it('admin tokens carry a unique jti', async () => {
    const [a, b] = [await adminLogin(), await adminLogin()];
    expect(typeof decode(a).jti).toBe('string');
    expect(decode(a).jti).not.toBe(decode(b).jti);
  });

  it('login → logout 204 → the same token is 401 everywhere; a second logout is still 204; other sessions keep working', async () => {
    const token = await adminLogin();
    const other = await adminLogin();
    expect((await overview(token)).statusCode).toBe(200);

    const out = await logout(token);
    expect(out.statusCode).toBe(204);
    expect(out.body).toBe('');

    const after = await overview(token);
    expect(after.statusCode).toBe(401);
    expect(after.json().error.code).toBe('UNAUTHORIZED');
    // Presign (admin allowed) also refuses the revoked token.
    const presign = await app.inject({
      method: 'POST',
      url: '/api/v1/uploads/presign',
      headers: { authorization: `Bearer ${token}` },
      payload: { purpose: 'ad', contentType: 'image/jpeg', sizeBytes: 1000 },
    });
    expect(presign.statusCode).toBe(401);

    // Idempotent: same token again (and a concurrent double-click) still 204, one revocation record.
    const again = await Promise.all([logout(token), logout(token)]);
    expect(again.map((r) => r.statusCode)).toEqual([204, 204]);
    const jti = decode(token).jti as string;
    expect(await RevokedToken.countDocuments({ jti })).toBe(1);

    // The record expires with the token (TTL index), never later than the token's own exp.
    const rec = await RevokedToken.findOne({ jti }).lean();
    expect(rec!.kind).toBe('admin');
    expect(rec!.expiresAt.getTime()).toBeLessThanOrEqual((decode(token).exp as number) * 1000);

    expect((await overview(other)).statusCode).toBe(200);
  });

  it('accepts the admin panel request shape: no body, no content-type; also an empty JSON body or {}', async () => {
    expect((await logout(await mintAdmin())).statusCode).toBe(204);
    const t = await mintAdmin();
    expect((await logout(t, { headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, payload: '' })).statusCode).toBe(204);
    expect((await overview(t)).statusCode).toBe(401);
    expect((await logout(await mintAdmin(), { payload: {} })).statusCode).toBe(204);
  });

  it('requires a valid admin token: none / garbage / rider token → 401', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/v1/admin/auth/logout' })).statusCode).toBe(401);
    expect((await logout('not-a-jwt')).statusCode).toBe(401);
    const req = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/request', payload: { phone: '9811112222', app: 'customer' } });
    const ver = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/verify',
      payload: { phone: '9811112222', app: 'customer', code: req.json().data.debugCode },
    });
    const v = ver.json().data as { accessToken: string; refreshToken: string };
    expect((await logout(v.accessToken)).statusCode).toBe(401);
    expect((await logout(v.refreshToken)).statusCode).toBe(401);
  });

  it('legacy admin tokens without jti still work until they expire; logout is 204 but cannot revoke them', async () => {
    const legacy = await app.jwt.sign({ sub: 'ops@prila.local', typ: 'admin' }, { expiresIn: '8h' });
    expect(decode(legacy).jti).toBeUndefined();
    expect((await overview(legacy)).statusCode).toBe(200);
    expect((await logout(legacy)).statusCode).toBe(204);
    expect((await overview(legacy)).statusCode).toBe(200);
  });

  it('revocation is read from MongoDB, so a logout on another instance is honoured (no negative cache)', async () => {
    const token = await mintAdmin();
    expect((await overview(token)).statusCode).toBe(200);
    // Simulate another API instance writing the revocation directly.
    await RevokedToken.create({ jti: decode(token).jti as string, kind: 'admin', expiresAt: new Date(Date.now() + 60_000) });
    expect((await overview(token)).statusCode).toBe(401);
  });

  it('admin socket: live socket is dropped on logout and the revoked token cannot reconnect', async () => {
    if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
    if (!app.io) attachSocket(app);
    const port = (app.server.address() as AddressInfo).port;
    const token = await mintAdmin();
    const other = await mintAdmin();

    const live = await connect(port, '/admin', token);
    expect(live.connected).toBe(true);
    const otherLive = await connect(port, '/admin', other);
    expect(otherLive.connected).toBe(true);

    expect((await logout(token)).statusCode).toBe(204);
    await Promise.race([live.closed, new Promise((_r, rej) => setTimeout(() => rej(new Error('socket not dropped')), 3000))]);

    const retry = await connect(port, '/admin', token);
    expect(retry.connected).toBe(false);
    expect(otherLive.ws.readyState).toBe(WebSocket.OPEN);
    for (const s of [live, otherLive, retry]) s.ws.close();
  });
});
