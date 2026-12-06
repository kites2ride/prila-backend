import { describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { DeviceToken, NotificationCampaign } from '../src/modules/push/model.js';
import { AppNotification } from '../src/modules/push/inbox.js';
import { _setMessagingForTests } from '../src/modules/push/service.js';
import {
  buildFcmMessage,
  incomingRideData,
  notifyEvent,
  renderEvent,
  sendToTokens,
} from '../src/modules/push/notificationService.js';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';

setupTestApp();

let seq = 0;
const phone = () => `9${String(1_000_000_000 + seq++).slice(1)}`;

async function rider() {
  const r = await Rider.create({ ...DONE_PROFILE, phone: phone(), name: 'Rider' });
  return { id: String(r._id), phone: r.phone, token: app.jwt.sign({ sub: String(r._id), typ: 'access' }) };
}
async function adminToken() {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/login',
    payload: { email: 'ops@prila.local', password: 'adminpass' },
  });
  return res.json().data.accessToken as string;
}
const auth = (t: string) => ({ authorization: `Bearer ${t}` });

describe('FCM delivery rules (pure)', () => {
  it('incoming ride request is data-only, high priority, 22 s TTL', () => {
    const m = buildFcmMessage({
      kind: 'urgent_data',
      ttlMs: 22_000,
      data: incomingRideData(
        {
          rideId: 'r1',
          serviceType: 'bike',
          farePaise: 4550,
          pickupName: 'A',
          dropName: 'B',
          tripDistM: 5200,
          expiresAt: '2026-11-27T10:00:22.000Z',
        },
        450,
      ),
    });
    expect(m.notification).toBeUndefined();
    expect((m.android as { priority: string }).priority).toBe('high');
    expect((m.android as { ttl: number }).ttl).toBe(22_000);
    const d = m.data as Record<string, string>;
    expect(d.type).toBe('INCOMING_RIDE_REQUEST');
    expect(d.fare).toBe('46'); // strings only
    expect(d.pickupDistText).toBe('450 m');
    expect(d.tripDistText).toBe('5.2 km');
    expect(d.expiresAt).toBe('2026-11-27T10:00:22.000Z');
  });

  it('dismiss is data-only with a 15 s TTL', () => {
    const m = buildFcmMessage({
      kind: 'urgent_data',
      ttlMs: 15_000,
      data: { type: 'RIDE_REQUEST_DISMISS', rideId: 'r1' },
    });
    expect(m.notification).toBeUndefined();
    expect((m.android as { ttl: number }).ttl).toBe(15_000);
  });

  it('live updates collapse per ride on Android and APNs', () => {
    const m = buildFcmMessage({
      kind: 'live',
      title: 't',
      body: 'b',
      collapseKey: 'ride_live_r1',
      channelId: 'prila_live_trip_v1',
    });
    expect((m.android as { collapseKey: string }).collapseKey).toBe('ride_live_r1');
    expect((m.apns as { headers: Record<string, string> }).headers['apns-collapse-id']).toBe('ride_live_r1');
  });

  it('promos are normal priority, 24 h TTL, with a banner image', () => {
    const m = buildFcmMessage({ kind: 'promo', title: 't', body: 'b', imageUrl: 'https://x.test/a.png' });
    const a = m.android as { priority: string; ttl: number; notification: { imageUrl: string } };
    expect(a.priority).toBe('normal');
    expect(a.ttl).toBe(86_400_000);
    expect(a.notification.imageUrl).toBe('https://x.test/a.png');
    expect((m.apns as { headers: Record<string, string> }).headers['apns-priority']).toBe('5');
  });

  it('templates render the spec copy', () => {
    expect(
      renderEvent('RIDE_ASSIGNED', { pilotName: 'Ravi', vehicleModel: 'Bike', plate: 'TS09AB1234', eta: 4, otp: '4821' }),
    ).toMatchObject({
      title: 'Captain Ravi is on the way',
      body: 'Bike • TS09AB1234 • Arriving in 4 min • OTP: 4821',
    });
    expect(renderEvent('RIDE_ARRIVED', { otp: '4821' }).body).toBe('Share OTP 4821 to start your trip.');
    expect(renderEvent('RIDE_COMPLETED', { fare: 85, pilotName: 'Ravi' })).toMatchObject({
      title: 'Trip completed • ₹85',
      body: 'Thanks for riding with Prila. Tap to rate Ravi.',
    });
  });
});

describe('device tokens + inbox API', () => {
  it('moves a token to the new user when another account signs in on the same phone', async () => {
    const a = await rider();
    const b = await rider();
    const token = 'fcm-token-shared-device-0001';
    for (const u of [a, b]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/notifications/token',
        headers: auth(u.token),
        payload: { token, platform: 'android', appVersion: '1.0.0', notificationsEnabled: true },
      });
      expect(res.statusCode).toBe(200);
    }
    const rows = await DeviceToken.find({ token }).lean();
    expect(rows).toHaveLength(1);
    expect(String(rows[0]!.userId)).toBe(b.id);
    expect((await Rider.findById(a.id).lean())!.devices?.some((d) => d.pushToken === token)).toBe(false);
  });

  it('logout removes the token', async () => {
    const a = await rider();
    const token = 'fcm-token-logout-device-0002';
    await app.inject({
      method: 'POST',
      url: '/api/v1/notifications/token',
      headers: auth(a.token),
      payload: { token, platform: 'android' },
    });
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/v1/notifications/token',
      headers: auth(a.token),
      payload: { token },
    });
    expect(res.statusCode).toBe(200);
    expect(await DeviceToken.countDocuments({ token })).toBe(0);
  });

  it('inbox: events land with category, unread count, filter, read and read-all', async () => {
    const a = await rider();
    await notifyEvent('RIDE_ASSIGNED', a.id, { rideId: String(new Types.ObjectId()), pilotName: 'Ravi', otp: '1111' });
    await notifyEvent('WALLET_CREDIT', a.id, { amount: 50 });
    let res = await app.inject({ method: 'GET', url: '/api/v1/notifications', headers: auth(a.token) });
    let data = res.json().data;
    expect(data.unreadCount).toBe(2);
    expect(data.items.map((i: { type: string }) => i.type).sort()).toEqual(['RIDE_ASSIGNED', 'WALLET_CREDIT']);

    res = await app.inject({ method: 'GET', url: '/api/v1/notifications?category=offer', headers: auth(a.token) });
    expect(res.json().data.items).toHaveLength(1);

    const first = data.items[0].id as string;
    await app.inject({ method: 'PATCH', url: `/api/v1/notifications/${first}/read`, headers: auth(a.token) });
    data = (await app.inject({ method: 'GET', url: '/api/v1/notifications', headers: auth(a.token) })).json().data;
    expect(data.unreadCount).toBe(1);

    await app.inject({ method: 'PATCH', url: '/api/v1/notifications/read-all', headers: auth(a.token) });
    data = (await app.inject({ method: 'GET', url: '/api/v1/notifications', headers: auth(a.token) })).json().data;
    expect(data.unreadCount).toBe(0);
  });

  it('preferences: promoOptIn=false removes the user from campaigns', async () => {
    const a = await rider();
    await app.inject({
      method: 'POST',
      url: '/api/v1/notifications/token',
      headers: auth(a.token),
      payload: { token: 'fcm-token-promo-optout-0003', platform: 'android' },
    });
    await app.inject({
      method: 'PATCH',
      url: '/api/v1/notifications/preferences',
      headers: auth(a.token),
      payload: { promoOptIn: false },
    });
    const admin = await adminToken();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/notifications/audience-count',
      headers: auth(admin),
      payload: { audience: 'single_phone', targetPhone: `+91${a.phone}` },
    });
    expect(res.json().data).toMatchObject({ users: 1, devices: 0 });
  });
});

describe('FCM send results', () => {
  it('deletes dead tokens reported by FCM', async () => {
    const a = await rider();
    await DeviceToken.create({ userId: a.id, role: 'customer', token: 'dead-token-aaaaaaaa', platform: 'android' });
    await DeviceToken.create({ userId: a.id, role: 'customer', token: 'live-token-bbbbbbbb', platform: 'android' });
    _setMessagingForTests({
      send: async () => 'id',
      sendEachForMulticast: async (msg) => {
        const tokens = (msg as { tokens: string[] }).tokens;
        return {
          successCount: 1,
          failureCount: 1,
          responses: tokens.map((t) =>
            t.startsWith('dead')
              ? { success: false, error: { code: 'messaging/registration-token-not-registered' } }
              : { success: true },
          ),
        };
      },
    });
    try {
      const sum = await sendToTokens(['dead-token-aaaaaaaa', 'live-token-bbbbbbbb'], {
        kind: 'realtime',
        title: 't',
        body: 'b',
      });
      expect(sum).toMatchObject({ targeted: 2, success: 1, failure: 1 });
      expect(await DeviceToken.countDocuments({ token: 'dead-token-aaaaaaaa' })).toBe(0);
      expect(await DeviceToken.countDocuments({ token: 'live-token-bbbbbbbb' })).toBe(1);
    } finally {
      _setMessagingForTests(null);
    }
  });

  it('chunks multicast sends at 500 tokens', async () => {
    const sizes: number[] = [];
    _setMessagingForTests({
      send: async () => 'id',
      sendEachForMulticast: async (msg) => {
        const n = (msg as { tokens: string[] }).tokens.length;
        sizes.push(n);
        return { successCount: n, failureCount: 0, responses: Array.from({ length: n }, () => ({ success: true })) };
      },
    });
    try {
      const tokens = Array.from({ length: 1200 }, (_, i) => `bulk-token-${String(i).padStart(6, '0')}`);
      const sum = await sendToTokens(tokens, { kind: 'promo', title: 't', body: 'b' });
      expect(sizes).toEqual([500, 500, 200]);
      expect(sum.success).toBe(1200);
    } finally {
      _setMessagingForTests(null);
    }
  });
});

describe('admin broadcast', () => {
  it('requires admin, validates the phone and records the campaign (+ inbox)', async () => {
    const a = await rider();
    await app.inject({
      method: 'POST',
      url: '/api/v1/notifications/token',
      headers: auth(a.token),
      payload: { token: 'fcm-token-broadcast-0004', platform: 'android' },
    });
    const payload = {
      audience: 'single_phone',
      targetPhone: a.phone,
      title: 'Hello',
      body: 'Test push',
      deepLinkRoute: 'wallet',
      saveToInbox: true,
    };
    expect(
      (await app.inject({ method: 'POST', url: '/api/v1/admin/notifications/broadcast', payload })).statusCode,
    ).toBe(401);

    const admin = await adminToken();
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/notifications/broadcast',
      headers: auth(admin),
      payload: { ...payload, targetPhone: '12' },
    });
    expect(bad.statusCode).toBe(400);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/notifications/broadcast',
      headers: auth(admin),
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ users: 1, totalTargeted: 1 });

    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/notifications/campaigns',
      headers: auth(admin),
    });
    expect(list.json().data.items[0]).toMatchObject({ title: 'Hello', audience: 'single_phone', totalTargeted: 1 });
    expect(await NotificationCampaign.countDocuments()).toBeGreaterThan(0);

    const inbox = await AppNotification.find({ userId: a.id, type: 'CAMPAIGN' }).lean();
    expect(inbox).toHaveLength(1);
  });

  it('single_phone finds a pilot too', async () => {
    const p = await Pilot.create({ phone: phone(), status: 'active' });
    const admin = await adminToken();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/notifications/audience-count',
      headers: auth(admin),
      payload: { audience: 'single_phone', targetPhone: p.phone },
    });
    expect(res.json().data.users).toBe(1);
  });
});
