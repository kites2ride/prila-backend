import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { app, setupTestApp } from './helpers.js';
import { RevokedToken } from '../src/modules/auth/model.js';
import { ADMIN_ROOM, emitToAdmins } from '../src/modules/socket/admin.js';
import { attachSocket } from '../src/modules/socket/index.js';

setupTestApp();
// Runs before helpers' afterAll (hooks unwind in reverse): close the socket server so app.close() can finish.
afterAll(async () => {
  await app.io?.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mint = (expiresIn?: string): string =>
  app.jwt.sign({ sub: 'ops@prila.local', typ: 'admin', jti: randomUUID() }, expiresIn ? { expiresIn } : undefined);
const expMs = (t: string) => (app.jwt.decode(t) as { exp: number }).exp * 1000;

async function port() {
  if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
  if (!app.io) attachSocket(app);
  return (app.server.address() as AddressInfo).port;
}

/** Minimal Socket.IO v4 client over raw WebSocket (socket.io-client is not a dependency). */
async function connect(token: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${await port()}/socket.io/?EIO=4&transport=websocket`);
  const state = { ws, connected: false, serverDisconnect: false, closedAt: 0, events: [] as string[] };
  await new Promise<void>((resolve) => {
    ws.on('message', (d) => {
      const m = d.toString();
      if (m === '2') ws.send('3');
      else if (m.startsWith('0')) ws.send(`40/admin,${JSON.stringify({ token })}`);
      else if (m.startsWith('40/admin')) {
        state.connected = true;
        resolve();
      } else if (m.startsWith('44/admin')) resolve();
      else if (m.startsWith('41/admin')) state.serverDisconnect = true;
      else if (m.startsWith('42/admin,')) state.events.push(m);
    });
    ws.on('close', () => {
      state.closedAt = Date.now();
      resolve();
    });
    ws.on('error', () => resolve());
    setTimeout(resolve, 5000).unref();
  });
  return state;
}
const adminSockets = () => app.io.of('/admin').sockets.size;

describe('admin SOS socket ends with its token', () => {
  it('is disconnected at `exp` and gets no further alerts; a longer token stays connected', async () => {
    const token = mint('3s');
    const short = await connect(token);
    const long = await connect(mint('8h'));
    expect([short.connected, long.connected]).toEqual([true, true]);
    emitToAdmins(app, 'admin:sos_alert', { id: 'before' });
    await vi.waitFor(() => expect(short.closedAt).toBeGreaterThan(0), { timeout: 5000 });
    expect(short.closedAt).toBeGreaterThanOrEqual(expMs(token));
    expect(short.closedAt - expMs(token)).toBeLessThan(1500);
    // The explicit disconnect packet makes socket.io-client stop instead of reconnecting in a loop.
    expect(short.serverDisconnect).toBe(true);

    emitToAdmins(app, 'admin:sos_alert', { id: 'after' });
    await vi.waitFor(() => expect(long.events).toHaveLength(2));
    expect(short.events).toHaveLength(1);
    expect(long.ws.readyState).toBe(WebSocket.OPEN);
    expect((await connect(token)).connected).toBe(false); // the expired token cannot come back
    long.ws.close();
    await vi.waitFor(() => expect(adminSockets()).toBe(0));
  });

  it('timer: unref-ed, cleared on disconnect, and never above the setTimeout limit', async () => {
    await port();
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const lifetimeTimers = () =>
      spy.mock.calls.flatMap(([, ms], i) => (Number(ms) > 3_600_000 ? [{ ms: Number(ms), timer: spy.mock.results[i]!.value as NodeJS.Timeout & { _destroyed: boolean } }] : []));
    const s = await connect(mint('60d')); // 60 days > 2^31 ms: passed straight to setTimeout it would fire at once
    expect(s.connected).toBe(true);
    await sleep(200);
    expect(s.ws.readyState).toBe(WebSocket.OPEN);
    expect(lifetimeTimers()).toHaveLength(1);
    const [{ ms, timer }] = lifetimeTimers() as [{ ms: number; timer: NodeJS.Timeout & { _destroyed: boolean } }];
    expect(ms).toBe(2 ** 31 - 1);
    expect(timer.hasRef()).toBe(false);
    expect(timer._destroyed).toBe(false);
    s.ws.close();
    await vi.waitFor(() => expect(timer._destroyed).toBe(true));
  });

  it('a token that runs out during the handshake never joins the alert room', async () => {
    await port();
    const token = mint('2s');
    vi.spyOn(RevokedToken, 'exists').mockImplementationOnce((async () => {
      await sleep(expMs(token) - Date.now() + 100);
      return null;
    }) as never);
    const s = await connect(token);
    await vi.waitFor(() => expect(s.closedAt).toBeGreaterThan(0));
    expect(app.io.of('/admin').adapter.rooms.get(ADMIN_ROOM)).toBeUndefined();
    expect(adminSockets()).toBe(0);
  });

  it('refuses an admin token without `exp`', async () => {
    const token = mint();
    expect(app.jwt.decode<{ exp?: number }>(token)!.exp).toBeUndefined();
    const s = await connect(token);
    expect(s.connected).toBe(false);
    s.ws.close();
  });
});
