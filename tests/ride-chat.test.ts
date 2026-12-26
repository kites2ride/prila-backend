import { beforeEach, describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { Ride } from '../src/modules/rides/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { ConfigSingleton } from '../src/modules/app/model.js';
import { AppNotification } from '../src/modules/push/inbox.js';
import { RideMessage } from '../src/modules/chat/model.js';
import { chatPreview } from '../src/modules/chat/service.js';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';

setupTestApp();

const pt = { type: 'Point', coordinates: [79.59, 17.97] };

async function setChat(customer: boolean, pilot: boolean) {
  await ConfigSingleton.updateOne({ key: 'app_config_customer' }, { $set: { 'value.flags.chat': customer } });
  await ConfigSingleton.updateOne({ key: 'app_config_pilot' }, { $set: { 'value.flags.chat': pilot } });
}

async function makeRide(status = 'pilot_arriving') {
  const rider = await Rider.create({ ...DONE_PROFILE, phone: `+9190000${Math.floor(10000 + Math.random() * 89999)}` });
  const pilot = await Pilot.create({
    phone: `+9191000${Math.floor(10000 + Math.random() * 89999)}`, name: 'Ravi Kumar', vehicleType: 'bike', vehicleNumber: 'TS01AB1234',
  });
  const { insertedId } = await Ride.collection.insertOne({
    riderId: rider._id, pilotId: pilot._id, serviceType: 'bike', status, quoteId: `q-${Math.random()}`,
    distanceM: 1000, durationSec: 300,
    pickup: { name: 'Hanamkonda', address: 'Hanamkonda', location: pt },
    drop: { name: 'Kazipet', address: 'Kazipet', location: pt },
    fareTotalPaise: 3500, fare: { discountPaise: 0 }, paymentMethod: 'cash', createdAt: new Date(), updatedAt: new Date(),
  });
  const riderAuth = { authorization: `Bearer ${app.jwt.sign({ sub: String(rider._id), typ: 'access' })}` };
  const pilotAuth = { authorization: `Bearer ${app.jwt.sign({ sub: String(pilot._id), typ: 'pilot' })}` };
  return { rideId: String(insertedId), rider, pilot, riderAuth, pilotAuth };
}

const riderSend = (rideId: string, headers: Record<string, string>, body: unknown) =>
  app.inject({ method: 'POST', url: `/api/v1/rides/${rideId}/messages`, headers, payload: body as object });
const pilotSend = (rideId: string, headers: Record<string, string>, body: unknown) =>
  app.inject({ method: 'POST', url: `/api/v1/pilot/rides/${rideId}/messages`, headers, payload: body as object });

beforeEach(async () => {
  await RideMessage.deleteMany({});
});

describe('in-ride chat', () => {
  it('blocks sends while the flag is off (either app)', async () => {
    const r = await makeRide();
    const off = await riderSend(r.rideId, r.riderAuth, { body: 'hi' });
    expect(off.statusCode).toBe(403);
    expect(off.json().error.code).toBe('CHAT_DISABLED');

    await setChat(true, false);
    expect((await pilotSend(r.rideId, r.pilotAuth, { body: 'hi' })).json().error.code).toBe('CHAT_DISABLED');

    const list = (await app.inject({ method: 'GET', url: `/api/v1/rides/${r.rideId}/messages`, headers: r.riderAuth })).json().data;
    expect(list).toMatchObject({ items: [], canSend: false, enabled: false });
  });

  it('delivers rider ↔ pilot messages, marks them read and validates the body', async () => {
    await setChat(true, true);
    const r = await makeRide();
    const sent = await riderSend(r.rideId, r.riderAuth, { body: '  Where are you?  ' });
    expect(sent.statusCode).toBe(200);
    expect(sent.json().data).toMatchObject({ senderRole: 'rider', body: 'Where are you?', readAt: null });

    expect((await pilotSend(r.rideId, r.pilotAuth, { body: 'On the way' })).statusCode).toBe(200);

    const pilotView = (await app.inject({ method: 'GET', url: `/api/v1/pilot/rides/${r.rideId}/messages`, headers: r.pilotAuth })).json().data;
    expect(pilotView.canSend).toBe(true);
    expect(pilotView.items.map((m: { body: string }) => m.body)).toEqual(['Where are you?', 'On the way']);
    expect(pilotView.items[0].readAt).not.toBeNull(); // rider's message, read by the pilot
    expect(pilotView.items[1].readAt).toBeNull(); // own message, not yet read by the rider

    const after = pilotView.items[0].createdAt;
    const incremental = (await app.inject({ method: 'GET', url: `/api/v1/rides/${r.rideId}/messages?after=${encodeURIComponent(after)}`, headers: r.riderAuth })).json().data;
    expect(incremental.items.map((m: { body: string }) => m.body)).toEqual(['On the way']);

    for (const bad of [{ body: '   ' }, { body: 'x'.repeat(501) }, { body: '<b>hi</b>' }, { body: 'hi', imageUrl: 'x' }]) {
      expect((await riderSend(r.rideId, r.riderAuth, bad)).statusCode).toBe(400);
    }
  });

  it('rejects users who are not the ride rider or its assigned pilot', async () => {
    await setChat(true, true);
    const r = await makeRide();
    const other = await makeRide();
    expect((await riderSend(r.rideId, other.riderAuth, { body: 'hi' })).statusCode).toBe(403);
    expect((await pilotSend(r.rideId, other.pilotAuth, { body: 'hi' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/api/v1/rides/${r.rideId}/messages`, headers: other.riderAuth })).statusCode).toBe(403);
    // A rider token cannot use the pilot route, and an admin token cannot post at all.
    expect((await pilotSend(r.rideId, r.riderAuth, { body: 'hi' })).statusCode).toBe(403);
    expect((await riderSend(String(new Types.ObjectId()), r.riderAuth, { body: 'hi' })).statusCode).toBe(404);
  });

  it('rejects sends once the trip has started or ended, but keeps the log readable', async () => {
    await setChat(true, true);
    const r = await makeRide('pilot_arrived');
    expect((await riderSend(r.rideId, r.riderAuth, { body: 'Coming' })).statusCode).toBe(200);
    for (const status of ['in_progress', 'completed', 'cancelled_by_rider']) {
      await Ride.collection.updateOne({ _id: new Types.ObjectId(r.rideId) }, { $set: { status } });
      const res = await pilotSend(r.rideId, r.pilotAuth, { body: 'hello' });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('CHAT_CLOSED');
    }
    const list = (await app.inject({ method: 'GET', url: `/api/v1/rides/${r.rideId}/messages`, headers: r.riderAuth })).json().data;
    expect(list).toMatchObject({ canSend: false, enabled: true });
    expect(list.items).toHaveLength(1);
  });

  it('rate-limits sends per user and ride', async () => {
    await setChat(true, true);
    const r = await makeRide();
    for (let i = 0; i < 10; i++) expect((await riderSend(r.rideId, r.riderAuth, { body: `m${i}` })).statusCode).toBe(200);
    const limited = await riderSend(r.rideId, r.riderAuth, { body: 'one more' });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
    // The other side has its own budget.
    expect((await pilotSend(r.rideId, r.pilotAuth, { body: 'ok' })).statusCode).toBe(200);
  });

  it('triggers the chat push templates and collapses a burst into one notification', async () => {
    await setChat(true, true);
    const r = await makeRide();
    await pilotSend(r.rideId, r.pilotAuth, { body: 'Reached\n\npickup' });
    await pilotSend(r.rideId, r.pilotAuth, { body: 'Please come' });
    await riderSend(r.rideId, r.riderAuth, { body: 'Coming' });
    await new Promise((res) => setTimeout(res, 100)); // notifyEvent is fire-and-forget

    const riderInbox = await AppNotification.find({ userId: r.rider._id, type: 'CHAT_MESSAGE' }).lean();
    expect(riderInbox).toHaveLength(1);
    expect(riderInbox[0]!).toMatchObject({ category: 'chat', title: 'Message from Ravi', body: 'Reached pickup' });
    expect((riderInbox[0]!.data as Record<string, string>).deepLink).toBe(`prila://ride/${r.rideId}/chat`);

    const pilotInbox = await AppNotification.find({ userId: r.pilot._id, type: 'CHAT_MESSAGE_PILOT' }).lean();
    expect(pilotInbox).toHaveLength(1);
    expect((pilotInbox[0]!.data as Record<string, string>).deepLink).toBe(`prilapilot://ride/${r.rideId}/chat`);

    // Once the rider has read the thread, the next pilot message notifies again.
    await app.inject({ method: 'GET', url: `/api/v1/rides/${r.rideId}/messages`, headers: r.riderAuth });
    await pilotSend(r.rideId, r.pilotAuth, { body: 'I am here' });
    await new Promise((res) => setTimeout(res, 100));
    expect(await AppNotification.countDocuments({ userId: r.rider._id, type: 'CHAT_MESSAGE' })).toBe(2);
    expect(chatPreview('a'.repeat(200))).toHaveLength(80);
  });

  it('gives admins a read-only log and keeps app users out of it', async () => {
    await setChat(true, true);
    const r = await makeRide();
    await riderSend(r.rideId, r.riderAuth, { body: 'Hi' });
    await pilotSend(r.rideId, r.pilotAuth, { body: 'Hello' });
    const login = await app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' } });
    const admin = { authorization: `Bearer ${login.json().data.accessToken as string}` };

    const res = await app.inject({ method: 'GET', url: `/api/v1/admin/rides/${r.rideId}/messages`, headers: admin });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.items.map((m: { senderRole: string; body: string }) => `${m.senderRole}:${m.body}`)).toEqual(['rider:Hi', 'pilot:Hello']);
    // Admin reads never mark messages as read.
    expect(res.json().data.items.every((m: { readAt: unknown }) => m.readAt === null)).toBe(true);

    expect((await app.inject({ method: 'GET', url: `/api/v1/admin/rides/${r.rideId}/messages`, headers: r.riderAuth })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/v1/admin/rides/${r.rideId}/messages`, headers: admin, payload: { body: 'x' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/v1/admin/rides/${String(new Types.ObjectId())}/messages`, headers: admin })).statusCode).toBe(404);
  });
});
