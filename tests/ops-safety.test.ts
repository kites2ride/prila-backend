import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../src/config/env.js';
import { AdminAuditLog, ConfigSingleton } from '../src/modules/app/model.js';
import { Pilot } from '../src/modules/auth/model.js';
import { LedgerEntry, PilotWallet } from '../src/modules/ledger/model.js';
import { computeCancelRate7d } from '../src/modules/ledger/service.js';
import { AppNotification } from '../src/modules/push/inbox.js';
import { Ride } from '../src/modules/rides/model.js';
import { sweepStaleRides } from '../src/modules/rides/sweeper.js';
import { SosAlert } from '../src/modules/sos/model.js';
import { SupportConfig } from '../src/modules/support/model.js';
import { app, setupTestApp } from './helpers.js';
import { call, completeRide, DROP, estimateAndBook, newPilot, newRider, nextSeq, PICKUP, runRide, seedRideDoc, setFare } from './flow.js';
import { adminToken, api, OID } from './security/util.js';

setupTestApp();

let admin = '';
beforeEach(async () => {
  admin ||= await adminToken();
});
afterEach(() => vi.unstubAllGlobals());

const until = async (fn: () => unknown, ms = 4000) => {
  const end = Date.now() + ms;
  while (!(await fn()) && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return fn();
};
const suspend = (id: string) => api('POST', `/admin/pilots/${id}/suspend`, { token: admin, body: { reason: 'unsafe driving' } });
const unsuspend = (id: string) => api('POST', `/admin/pilots/${id}/unsuspend`, { token: admin });
const quality = (patch: Record<string, unknown>) =>
  ConfigSingleton.updateOne({ key: 'pilot_quality' }, { $set: Object.fromEntries(Object.entries(patch).map(([k, v]) => [`value.${k}`, v])) });

describe('suspending a pilot never strands the rider', () => {
  it('before pickup: the ride goes to another pilot', async () => {
    const [rider, bad] = [await newRider(), await newPilot()];
    const { rideId } = await runRide(rider, bad, 'accepted');
    const good = await newPilot();
    const res = await suspend(bad.id);
    expect(res.status, res.raw).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'suspended', ride: { rideId, outcome: 'searching_again' } });
    const ride = (await Ride.findById(rideId))!;
    expect(ride.pilotId ?? null).toBeNull();
    expect(ride.status).toBe('searching');
    expect(await until(async () => ((await Ride.findById(rideId))!.currentBatchPilotIds ?? []).map(String).includes(good.id))).toBe(true);
    expect((await call(good.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: `acc-${nextSeq()}-susp` })).statusCode).toBe(200);
    // It is not held against the suspended pilot's cancel rate.
    expect((await computeCancelRate7d(bad.id)).cancelledByPilot).toBe(0);
  });

  it('during the trip: the ride ends free of charge and the rider can book again', async () => {
    const [rider, bad] = [await newRider(), await newPilot()];
    const { rideId } = await runRide(rider, bad);
    const res = await suspend(bad.id);
    expect(res.body.data.ride).toEqual({ rideId, outcome: 'ended' });
    expect(await Ride.findById(rideId)).toMatchObject({ status: 'cancelled_by_system', cancelReasonCode: 'pilot_suspended', cancellationFeePaise: 0 });
    expect((await estimateAndBook(rider)).statusCode).toBe(200);
  });
});

describe('suspend / unsuspend are recorded, and never revive a deleted account', () => {
  it('writes one audit row each; an unknown pilot is a 404', async () => {
    const p = await newPilot();
    await suspend(p.id);
    await unsuspend(p.id);
    const rows = await AdminAuditLog.find({ 'meta.pilotId': p.id }).sort({ createdAt: 1 }).lean();
    expect(rows.map((r) => [r.action, r.actor])).toEqual([['pilot.suspend', 'ops@prila.local'], ['pilot.unsuspend', 'ops@prila.local']]);
    expect(rows[0]).toMatchObject({ before: { status: 'active' }, after: { status: 'suspended', suspendReason: 'unsafe driving' } });
    expect((await Pilot.findById(p.id))!.status).toBe('active');
    expect((await suspend(OID)).status).toBe(404);
    expect((await unsuspend(OID)).status).toBe(404);
  });

  it('a deleted pilot stays deleted through suspend and unsuspend', async () => {
    const p = await newPilot({}, false);
    expect((await api('DELETE', '/pilot/account', { token: p.token })).status).toBe(204);
    expect((await suspend(p.id)).body.data).toMatchObject({ status: 'deleted', ride: null });
    expect((await Pilot.findById(p.id))!.status).toBe('deleted');
    expect((await unsuspend(p.id)).body.data.status).toBe('deleted');
    expect((await Pilot.findById(p.id))!.status).toBe('deleted');
  });

  it('admin cancel and settling dues are recorded too', async () => {
    const [rider, p] = [await newRider(), await newPilot()];
    const { rideId } = await runRide(rider, p, 'accepted');
    expect((await api('POST', `/admin/rides/${rideId}/cancel`, { token: admin, body: { reasonCode: 'admin_cancel', reasonText: 'Stuck ride' } })).status).toBe(200);
    expect(await AdminAuditLog.findOne({ action: 'ride.cancel', 'meta.rideId': rideId })).toMatchObject({ actor: 'ops@prila.local', after: { status: 'cancelled_by_system', reasonText: 'Stuck ride' } });

    await PilotWallet.updateOne({ pilotId: p.id }, { $set: { duesPaise: 5000 } }, { upsert: true });
    const settle = await api('POST', `/admin/pilots/${p.id}/dues/settle`, { token: admin, body: { amountPaise: 3000, note: 'cash at office', idempotencyKey: `settle-${nextSeq()}-key` } });
    expect(settle.status, settle.raw).toBe(200);
    expect(await AdminAuditLog.findOne({ action: 'pilot.dues_settle', 'meta.pilotId': p.id })).toMatchObject({ before: { duesPaise: 5000 }, after: { duesPaise: 2000 } });
  });
});

describe('cancel rate: a pilot cancel counts although the ride moves on', () => {
  /** `n` rides this pilot accepted, `cancelled` of which they gave back. */
  async function history(pilotId: string, n: number, cancelled: number, reasonCode = 'other') {
    for (let i = 0; i < n; i++) {
      const riderId = (await newRider()).id;
      await seedRideDoc(i < cancelled ? { riderId, pilotCancellations: [{ pilotId, at: new Date(), reasonCode }] } : { riderId, pilotId });
    }
  }
  const goOnline = (p: { token: string }) => call(p.token, 'POST', '/pilot/online', { online: true, lat: PICKUP.lat, lng: PICKUP.lng });

  it('over the limit: cannot go online; too few trips, or limit 1 (off): can', async () => {
    const p = await newPilot({}, false);
    await history(p.id, 6, 4);
    expect(await computeCancelRate7d(p.id)).toMatchObject({ assigned: 6, cancelledByPilot: 4 });
    const refused = await goOnline(p);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toMatchObject({ code: 'QUALITY_GATE' });
    expect(refused.json().error.message).toContain('67%');
    await quality({ maxCancelRate7d: 1 });
    expect((await goOnline(p)).statusCode).toBe(200);
    await quality({ maxCancelRate7d: 0.5 });

    const fewTrips = await newPilot({}, false);
    await history(fewTrips.id, 3, 3);
    expect((await goOnline(fewTrips)).statusCode).toBe(200);
  });

  it('a man on a women-only ride is not held against the pilot; nor is a pilot stopped in the middle of a trip', async () => {
    const p = await newPilot({}, false);
    await history(p.id, 6, 6, 'MALE_PASSENGER_ON_SHAKTHI');
    expect((await computeCancelRate7d(p.id)).cancelledByPilot).toBe(0);
    expect((await goOnline(p)).statusCode).toBe(200);

    const busy = await newPilot({}, false);
    await history(busy.id, 6, 5);
    await seedRideDoc({ riderId: (await newRider()).id, pilotId: busy.id, status: 'in_progress', paymentStatus: 'unpaid' });
    expect((await goOnline(busy)).statusCode).toBe(200);
  });

  it('auto-suspend acts only when ops turned it on', async () => {
    const cancelOne = async (p: { id: string; token: string }) => {
      const { rideId } = await runRide(await newRider(), p, 'accepted');
      expect((await call(p.token, 'POST', `/pilot/rides/${rideId}/cancel`, { reasonCode: 'vehicle_problem' })).statusCode).toBe(200);
    };
    const p = await newPilot();
    await history(p.id, 5, 5);
    await cancelOne(p);
    await new Promise((r) => setTimeout(r, 300));
    expect((await Pilot.findById(p.id))!.status).toBe('active');

    await quality({ autoSuspendEnabled: true });
    try {
      const q = await newPilot();
      await history(q.id, 5, 5);
      await cancelOne(q);
      expect(await until(async () => (await Pilot.findById(q.id))!.status === 'suspended')).toBe(true);
      expect((await Pilot.findById(q.id))!.suspendReason).toMatch(/^Automatic: You cancelled 100%/);
      expect(await until(() => AdminAuditLog.exists({ action: 'pilot.suspend', actor: 'system', 'meta.pilotId': q.id }))).toBeTruthy();
    } finally {
      await quality({ autoSuspendEnabled: false });
    }
  });
});

describe('SOS reaches the ops phone by SMS', () => {
  const trigger = (token: string) => api('POST', '/sos/trigger', { token, body: { lat: 17.9689, lng: 79.5941 } });
  async function setup(over: Record<string, string>, phone = '9876543210') {
    const before = { ...env() };
    Object.assign(env(), { SMS_PROVIDER: 'msg91', MSG91_AUTH_KEY: 'k-test', MSG91_TEMPLATE_ID: 'otp-tpl', MSG91_SOS_TEMPLATE_ID: 'sos-tpl', ...over });
    await SupportConfig.updateOne({ _id: 'default' }, { $set: { sosNotifyPhone: phone } }, { upsert: true });
    return () => void Object.assign(env(), before);
  }
  const answer = (type: string) => new Response(JSON.stringify({ type, message: 'x' }), { status: 200 });

  it('sends who and which number, once per alert', async () => {
    const restore = await setup({});
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => answer('success'));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const rider = await newRider({ phone: '+919812340001' });
      expect((await trigger(rider.token)).status).toBe(201);
      expect(await until(() => fetchMock.mock.calls.length)).toBe(1);
      expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string)).toMatchObject({
        template_id: 'sos-tpl',
        recipients: [{ mobiles: '919876543210', role: 'Customer', phone: '+919812340001' }],
      });
    } finally {
      restore();
    }
  });

  it.each([
    ['the SMS company refuses it (tried twice)', {}, '9876543210', 'sos_sms_failed', 2],
    ['no template is set', { MSG91_SOS_TEMPLATE_ID: '' }, '9876543210', 'sos_sms_not_configured', 0],
    ['no ops phone is set', {}, '', 'sos_sms_bad_phone', 0],
  ])('when %s, the SOS is still saved and the failure is logged', async (_n, over, phone, event, calls) => {
    const restore = await setup(over as Record<string, string>, phone as string);
    const fetchMock = vi.fn(async () => answer('error'));
    vi.stubGlobal('fetch', fetchMock);
    const error = vi.spyOn(app.log, 'error');
    try {
      const rider = await newRider();
      expect((await trigger(rider.token)).status).toBe(201);
      expect(await SosAlert.countDocuments({ userId: rider.id })).toBe(1);
      expect(await until(() => error.mock.calls.some(([o]) => (o as { event?: string })?.event === event))).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(calls as number);
    } finally {
      error.mockRestore();
      restore();
    }
  });
});

describe('a trip that ended without its money being recorded', () => {
  it('is settled by the sweeper, once; a trip that ended a moment ago is left to the normal path', async () => {
    const make = async (minAgo: number) => {
      const [riderId, pilotId] = [(await newRider()).id, (await newPilot({}, false)).id];
      const ride = await seedRideDoc({ riderId, pilotId, status: 'completed', completedAt: new Date(Date.now() - minAgo * 60_000) });
      return { id: String(ride._id), pilotId };
    };
    const [lost, fresh] = [await make(10), await make(0.5)];
    expect((await sweepStaleRides(app)).settled).toBe(1);
    const ride = (await Ride.findById(lost.id))!;
    expect(ride.status).toBe('paid');
    expect(ride.pilotNetPaise).toBeGreaterThan(0);
    const dues = (await PilotWallet.findOne({ pilotId: lost.pilotId }))!.duesPaise;
    expect(dues).toBe(ride.commissionPaise);
    expect((await Ride.findById(fresh.id))!.pilotNetPaise ?? null).toBeNull();
    expect((await sweepStaleRides(app)).settled).toBe(0);
    expect((await PilotWallet.findOne({ pilotId: lost.pilotId }))!.duesPaise).toBe(dues);
    expect(await LedgerEntry.countDocuments({ rideId: lost.id, type: 'pilot_net' })).toBe(1);
  });
});

describe('ride details', () => {
  it('pickup time is the way to the PICKUP, not the length of the trip', async () => {
    const [rider, pilot] = [await newRider(), await newPilot()];
    const { rideId } = await runRide(rider, pilot, 'accepted'); // the pilot stands at the pickup
    expect((await Ride.findById(rideId))!.pickupEtaSec).toBeLessThan(30);
  });

  it('platform revenue is the cut of the ride, with the platform fee counted once', async () => {
    const [rider, pilot] = [await newRider(), await newPilot()];
    await setFare();
    const { FareRule } = await import('../src/modules/app/model.js');
    await FareRule.updateMany({}, { $set: { platformFeePaise: 500 } });
    const book = (await estimateAndBook(rider)).json().data;
    await call(pilot.token, 'POST', `/pilot/rides/${book.id}/accept`, { idempotencyKey: `acc-${nextSeq()}-rev` });
    await call(pilot.token, 'POST', `/pilot/rides/${book.id}/arrived`);
    await call(pilot.token, 'POST', `/pilot/rides/${book.id}/start`, { otp: book.startOtp, idempotencyKey: `st-${nextSeq()}-rev` });
    expect((await completeRide(pilot, book.id, { collectedCash: true })).statusCode).toBe(200);
    const ride = (await Ride.findById(book.id))!;
    expect(ride.platformRevenuePaise).toBe(ride.fareTotalPaise! - ride.pilotNetPaise!);
  });

  it('an old "no pilot found" ride cannot be re-opened at its old fare', async () => {
    const rider = await newRider();
    await setFare();
    const id = (await estimateAndBook(rider)).json().data.id as string;
    const endedAgo = (min: number) =>
      Ride.updateOne({ _id: id }, { $set: { status: 'no_pilot_found' }, $push: { timeline: { at: new Date(Date.now() - min * 60_000), to: 'no_pilot_found', actor: 'system' } } });
    await endedAgo(11);
    const old = await call(rider.token, 'POST', `/rides/${id}/boost`, { boostPaise: 1000 });
    expect(old.statusCode).toBe(400);
    expect(old.json().error.code).toBe('QUOTE_EXPIRED');
    expect((await Ride.findById(id))!.status).toBe('no_pilot_found');
    await endedAgo(5);
    expect((await call(rider.token, 'POST', `/rides/${id}/boost`, { boostPaise: 1000 })).statusCode).toBe(200);
  });

  it('a share link stops working when the trip is over', async () => {
    const [rider, pilot] = [await newRider(), await newPilot()];
    const { rideId } = await runRide(rider, pilot);
    const token = (await call(rider.token, 'POST', `/rides/${rideId}/share`)).json().data.token as string;
    expect((await api('GET', `/share/rides/${token}`)).status).toBe(200);
    await completeRide(pilot, rideId, { collectedCash: true });
    const over = await api('GET', `/share/rides/${token}`);
    expect(over.status).toBe(410);
    expect(over.body.error.code).toBe('SHARE_EXPIRED');
    expect(over.raw).not.toContain(DROP.name);
  });
});

describe('support tickets: the team can read and answer them', () => {
  it('lists with the rider, answers, tells the rider, and records who did it', async () => {
    const rider = await newRider({ name: 'Lakshmi' });
    const made = await call(rider.token, 'POST', '/rider/support/tickets', { category: 'OTHER', subject: 'Lost umbrella', message: 'I left my umbrella on the bike.' });
    expect(made.statusCode, made.body).toBeLessThan(300);
    const id = made.json().data.id as string;

    const list = await api('GET', '/admin/support/tickets?status=open', { token: admin });
    expect(list.status, list.raw).toBe(200);
    expect(list.body.data.open).toBeGreaterThanOrEqual(1);
    expect(list.body.data.items.find((t: { id: string }) => t.id === id)).toMatchObject({ subject: 'Lost umbrella', rider: { id: rider.id, name: 'Lakshmi' } });

    const patch = (body: object, token = admin) => api('PATCH', `/admin/support/tickets/${id}`, { token, body });
    expect((await patch({ reply: 'We called your Captain.' })).body.data).toMatchObject({ status: 'in_progress', adminReply: 'We called your Captain.' });
    expect((await patch({ status: 'resolved' })).body.data).toMatchObject({ status: 'resolved', adminReply: 'We called your Captain.' });
    const mine = (await call(rider.token, 'GET', '/rider/support/tickets')).json().data.items[0];
    expect(mine).toMatchObject({ status: 'resolved', adminReply: 'We called your Captain.' });
    expect(mine.rider).toBeUndefined();
    expect(await AdminAuditLog.countDocuments({ action: 'support_ticket.update', 'meta.ticketId': id })).toBe(2);
    expect(await until(async () => (await AppNotification.countDocuments({ userId: rider.id })) >= 2)).toBe(true);

    expect((await patch({})).status).toBe(400);
    expect((await patch({ status: 'open' }, rider.token)).status).toBe(403);
    expect((await api('PATCH', `/admin/support/tickets/${OID}`, { token: admin, body: { status: 'open' } })).status).toBe(404);
  });
});
