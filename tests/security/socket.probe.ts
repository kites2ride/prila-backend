import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { afterAll } from 'vitest';
import { setupTestApp, app } from '../helpers.js';
import { attachSocket } from '../../src/modules/socket/index.js';
import { adminToken, forge, login, now, seedRide } from './util.js';

setupTestApp();
// Runs before helpers' afterAll (hooks unwind in reverse): close the socket server so app.close() can finish.
afterAll(async () => { await app.io?.close(); });

/** Minimal Socket.IO v4 client over raw WebSocket (socket.io-client is not a dependency). */
function connect(port: number, ns: string, token: string) {
  return new Promise<{ ws: WebSocket; events: string[]; connected: boolean }>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
    const state = { ws, events: [] as string[], connected: false };
    ws.on('message', (d) => {
      const m = d.toString();
      if (m === '2') ws.send('3'); // ping -> pong
      else if (m.startsWith('0')) ws.send(`40${ns},${JSON.stringify({ token })}`);
      else if (m.startsWith(`40${ns}`)) { state.connected = true; resolve(state); }
      else if (m.startsWith(`44${ns}`)) resolve(state);
      else if (m.startsWith(`42${ns},`)) state.events.push(m.slice(`42${ns},`.length));
    });
    ws.on('error', () => resolve(state));
    setTimeout(() => resolve(state), 3000);
  });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('15. socket.io namespaces', () => {
  it('rejects missing, forged and wrong-role tokens; accepts the right role', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    attachSocket(app);
    const port = (app.server.address() as AddressInfo).port;
    const rider = await login('customer', '9700000001');
    const pilot = await login('pilot', '9700000002');

    expect((await connect(port, '/rider', '')).connected).toBe(false);
    expect((await connect(port, '/rider', forge({ sub: rider.id, typ: 'access', exp: now() + 600 }, 'x'.repeat(32)))).connected).toBe(false);
    expect((await connect(port, '/rider', pilot.access)).connected).toBe(false);
    expect((await connect(port, '/pilot', rider.access)).connected).toBe(false);
    const ok = await connect(port, '/rider', rider.access);
    expect(ok.connected).toBe(true);
    ok.ws.close();
  });

  it('FINDING-PROBE: rider A cannot join the live-location room of rider B\'s ride', async () => {
    if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
    if (!app.io) attachSocket(app);
    const port = (app.server.address() as AddressInfo).port;
    const a = await login('customer', '9700000003');
    const b = await login('customer', '9700000004');
    const ride = await seedRide({ riderId: b.id, status: 'in_progress' });

    const attacker = await connect(port, '/rider', a.access);
    expect(attacker.connected).toBe(true);
    attacker.ws.send(`42/rider,${JSON.stringify(['join_ride', String(ride._id)])}`);
    await sleep(300);
    // What the server emits to the ride room while B's pilot drives (see rides/service.ts updatePilotLocation).
    app.io.of('/rider').to(`ride:${ride._id}`).emit('ride:location', { rideId: String(ride._id), lat: 17.97, lng: 79.59 });
    await sleep(300);
    expect(attacker.events.some((e) => e.includes('ride:location'))).toBe(false);
    attacker.ws.close();
  });

  it('FINDING-PROBE: an admin token may not open rider/pilot sockets and impersonate pilot location', async () => {
    if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
    if (!app.io) attachSocket(app);
    const port = (app.server.address() as AddressInfo).port;
    const admin = await adminToken();
    expect((await connect(port, '/pilot', admin)).connected).toBe(false);
  });
});
