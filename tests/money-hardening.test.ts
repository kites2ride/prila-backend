import { Types } from 'mongoose';
import { describe, expect, it } from 'vitest';
import { env } from '../src/config/env.js';
import { AdminAuditLog, ConfigSingleton } from '../src/modules/app/model.js';
import { Pilot } from '../src/modules/auth/model.js';
import { FraudFlag } from '../src/modules/fraud/model.js';
import { LedgerEntry, PilotWallet } from '../src/modules/ledger/model.js';
import { creditIncentive, requestPayout, settleDues, settleRideCompletion } from '../src/modules/ledger/service.js';
import { Ride } from '../src/modules/rides/model.js';
import { adminToken, api } from './security/util.js';
import { app, setupTestApp } from './helpers.js';
import { call, completeRide, estimateAndBook, newPilot, newRider, runRide, seedRideDoc, setFare } from './flow.js';

setupTestApp();

const setUpi = (on: boolean) => ((env() as unknown as { UPI_PAYMENTS_ENABLED: boolean }).UPI_PAYMENTS_ENABLED = on);

describe('UPI gate (UPI_PAYMENTS_ENABLED, default off)', () => {
  it('rejects paymentMethod upi at estimate and booking by default', async () => {
    setUpi(false);
    await setFare();
    const rider = await newRider();
    const est = await call(rider.token, 'POST', '/rides/estimate', { serviceType: 'bike', pickup: { lat: 17.9689, lng: 79.5941 }, drop: { lat: 17.97, lng: 79.6 }, paymentMethod: 'upi' });
    expect(est.statusCode).toBe(400);
    expect(est.json().error.code).toBe('PAYMENT_METHOD_UNAVAILABLE');
    const book = await estimateAndBook(rider, { paymentMethod: 'upi' });
    expect(book.statusCode).toBe(400);
    expect(book.json().error.code).toBe('PAYMENT_METHOD_UNAVAILABLE');
    expect(await Ride.countDocuments({ riderId: rider.id })).toBe(0);
  });

  it('accepts upi when the flag is on (cash stays available either way)', async () => {
    setUpi(true);
    try {
      await setFare();
      const rider = await newRider();
      const book = await estimateAndBook(rider, { paymentMethod: 'upi' });
      expect(book.statusCode, book.body).toBe(200);
      expect(book.json().data.paymentMethod).toBe('upi');
    } finally {
      setUpi(false);
    }
  });
});

describe('settlement never creates withdrawable balance from unverified online payment', () => {
  it('unpaid non-cash ride: net is held as pending, balance untouched', async () => {
    const pilot = await newPilot({}, false);
    const rider = await newRider();
    const ride = await seedRideDoc({ riderId: rider.id, pilotId: pilot.id, paymentMethod: 'upi', paymentStatus: 'unpaid' });
    await settleRideCompletion(String(ride._id));
    const w = await PilotWallet.findOne({ pilotId: pilot.id });
    expect(w!.balancePaise).toBe(0);
    expect(w!.pendingBalancePaise).toBeGreaterThan(0);
    const net = await LedgerEntry.findOne({ rideId: ride._id, type: 'pilot_net' });
    expect(net!.status).toBe('pending');
    await settleRideCompletion(String(ride._id)); // idempotent
    expect((await PilotWallet.findOne({ pilotId: pilot.id }))!.pendingBalancePaise).toBe(w!.pendingBalancePaise);
  });

  it('non-cash ride verified paid server-side: net is credited to balance', async () => {
    const pilot = await newPilot({}, false);
    const rider = await newRider();
    const ride = await seedRideDoc({ riderId: rider.id, pilotId: pilot.id, paymentMethod: 'upi', paymentStatus: 'paid' });
    await settleRideCompletion(String(ride._id));
    const w = await PilotWallet.findOne({ pilotId: pilot.id });
    expect(w!.balancePaise).toBeGreaterThan(0);
    expect(w!.pendingBalancePaise).toBe(0);
  });
});

describe('cash not collected (collectedCash:false) keeps the platform commission as disputed dues', () => {
  it('records disputed dues + flag + counter, and admin resolve settles them (collected / waived), idempotently', async () => {
    const rider = await newRider();
    const pilot = await newPilot();
    const { rideId } = await runRide(rider, pilot);
    const done = await completeRide(pilot, rideId, { collectedCash: false, notCollectedReason: 'rider_refused' });
    expect(done.statusCode, done.body).toBe(200);

    let w = (await PilotWallet.findOne({ pilotId: pilot.id }))!;
    expect(w.duesPaise).toBe(0);
    expect(w.disputedDuesPaise).toBe(1500); // 15% of Rs 100
    expect(w.balancePaise).toBe(0);
    const entry = await LedgerEntry.findOne({ rideId, type: 'disputed_dues' });
    expect(entry).toMatchObject({ amountPaise: 1500, status: 'disputed' });
    expect((await Pilot.findById(pilot.id))!.cashNotCollectedCount).toBe(1);
    expect(await FraudFlag.countDocuments({ type: 'CASH_NOT_COLLECTED', pilotId: pilot.id })).toBe(1);
    expect(done.json().data.commissionPaise).toBe(1500); // pilot-facing view keeps its own numbers

    const admin = await adminToken();
    const resolve = (id: string, body: object) => api('POST', `/admin/rides/${id}/payment-issue/resolve`, { token: admin, body });
    expect((await resolve(rideId, { note: 'Sender paid ops by UPI', outcome: 'collected' })).status).toBe(200);
    w = (await PilotWallet.findOne({ pilotId: pilot.id }))!;
    expect(w.duesPaise).toBe(1500);
    expect(w.disputedDuesPaise).toBe(0);
    expect((await resolve(rideId, { note: 'again please', outcome: 'collected' })).status).toBe(404); // closes once
    expect((await PilotWallet.findOne({ pilotId: pilot.id }))!.duesPaise).toBe(1500);
    expect(await AdminAuditLog.countDocuments({ action: 'payment_issue.resolve' })).toBe(1);

    // Waived: the held commission is cleared, not charged. Old clients (no outcome) default to 'collected'.
    const rider2 = await newRider();
    const r2 = await runRide(rider2, pilot);
    await completeRide(pilot, r2.rideId, { collectedCash: false });
    expect((await PilotWallet.findOne({ pilotId: pilot.id }))!.disputedDuesPaise).toBe(1500);
    expect((await resolve(r2.rideId, { note: 'Receiver really refused', outcome: 'waived' })).status).toBe(200);
    w = (await PilotWallet.findOne({ pilotId: pilot.id }))!;
    expect(w.disputedDuesPaise).toBe(0);
    expect(w.duesPaise).toBe(1500); // unchanged: the waived ride added nothing
  });

  it('a note-only resolve (older admin panel) defaults to collected', async () => {
    const rider = await newRider();
    const pilot = await newPilot();
    const { rideId } = await runRide(rider, pilot);
    await completeRide(pilot, rideId, { collectedCash: false });
    const admin = await adminToken();
    expect((await api('POST', `/admin/rides/${rideId}/payment-issue/resolve`, { token: admin, body: { note: 'sender paid' } })).status).toBe(200);
    expect((await PilotWallet.findOne({ pilotId: pilot.id }))!.duesPaise).toBe(1500);
  });
});

describe('dues cap (pilot_quality.maxCashDuesPaise, default 30000)', () => {
  it('blocks going online and accepting above the cap; allows exactly at the cap', async () => {
    const pilot = await newPilot({}, false);
    await PilotWallet.create({ pilotId: pilot.id, duesPaise: 30000 });
    expect((await call(pilot.token, 'POST', '/pilot/online', { online: true, lat: 17.9689, lng: 79.5941 })).statusCode).toBe(200);
    await PilotWallet.updateOne({ pilotId: pilot.id }, { $set: { duesPaise: 20000, disputedDuesPaise: 10001 } }); // disputed counts too
    const res = await call(pilot.token, 'POST', '/pilot/online', { online: true, lat: 17.9689, lng: 79.5941 });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('DUES_LIMIT_EXCEEDED');
    expect(res.json().error.details).toMatchObject({ owedPaise: 30001, maxCashDuesPaise: 30000 });

    // accept is blocked too
    await PilotWallet.updateOne({ pilotId: pilot.id }, { $set: { duesPaise: 30001, disputedDuesPaise: 0 } });
    const rider = await newRider();
    await setFare();
    const book = await estimateAndBook(rider);
    const rideId = book.json().data.id as string;
    const acc = await call(pilot.token, 'POST', `/pilot/rides/${rideId}/accept`, { idempotencyKey: 'idem-dues-accept' });
    expect(acc.statusCode).toBe(403);
    expect(acc.json().error.code).toBe('DUES_LIMIT_EXCEEDED');
  });

  it('the cap is admin config', async () => {
    const pilot = await newPilot({}, false);
    await PilotWallet.create({ pilotId: pilot.id, duesPaise: 5000 });
    const doc = await ConfigSingleton.findOne({ key: 'pilot_quality' });
    await ConfigSingleton.updateOne({ key: 'pilot_quality' }, { $set: { value: { ...(doc!.value as object), maxCashDuesPaise: 4000 } } });
    expect((await call(pilot.token, 'POST', '/pilot/online', { online: true, lat: 17.9689, lng: 79.5941 })).json().error.code).toBe('DUES_LIMIT_EXCEEDED');
  });

  it('payout is offset by dues: only balance - dues can be requested (DUES_OUTSTANDING)', async () => {
    const pilot = await newPilot({ payout: { method: 'upi', upiId: 'ravi@okaxis', updatedAt: new Date() } }, false);
    await PilotWallet.create({ pilotId: pilot.id, balancePaise: 10000, duesPaise: 3000, disputedDuesPaise: 1000 });
    const over = await call(pilot.token, 'POST', '/pilot/payouts', { amountPaise: 6001 });
    expect(over.statusCode).toBe(400);
    expect(over.json().error.code).toBe('DUES_OUTSTANDING');
    expect(over.json().error.details.maxPayoutPaise).toBe(6000);
    expect((await call(pilot.token, 'POST', '/pilot/payouts', { amountPaise: 6000 })).statusCode).toBe(200);
  });

  it('admin pay re-checks dues that grew after the request', async () => {
    const pilot = await newPilot({ payout: { method: 'upi', upiId: 'ravi@okaxis', updatedAt: new Date() } }, false);
    await PilotWallet.create({ pilotId: pilot.id, balancePaise: 10000 });
    const p = await call(pilot.token, 'POST', '/pilot/payouts', { amountPaise: 8000 });
    expect(p.statusCode).toBe(200);
    await PilotWallet.updateOne({ pilotId: pilot.id }, { $set: { duesPaise: 3000 } });
    const admin = await adminToken();
    const pay = await api('POST', `/admin/payouts/${p.json().data.id}/process`, { token: admin, body: { action: 'pay', paymentRef: 'UTR1234567' } });
    expect(pay.status).toBe(400);
    expect((await PilotWallet.findOne({ pilotId: pilot.id }))!.balancePaise).toBe(10000);
  });
});

describe('atomic wallet updates', () => {
  it('N parallel creditIncentive with the same key credit exactly once', async () => {
    const pilot = await newPilot({}, false);
    const results = await Promise.all(Array.from({ length: 12 }, () => creditIncentive(pilot.id, 500, 'incentive:RUSH:one-day', 'RUSH', 'Rush')));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await PilotWallet.findOne({ pilotId: pilot.id }))!.balancePaise).toBe(500);
    expect(await LedgerEntry.countDocuments({ idempotencyKey: 'incentive:RUSH:one-day' })).toBe(1);
  });

  it('parallel credits with different keys never lose an update ($inc, not read-modify-save)', async () => {
    const pilot = await newPilot({}, false);
    await Promise.all(Array.from({ length: 15 }, (_, i) => creditIncentive(pilot.id, 100, `incentive:K${i}`, `K${i}`)));
    expect((await PilotWallet.findOne({ pilotId: pilot.id }))!.balancePaise).toBe(1500);
  });

  it('parallel settleDues with one idempotencyKey settles once; without a key the total can never exceed the dues', async () => {
    const pilot = await newPilot({}, false);
    await PilotWallet.create({ pilotId: pilot.id, duesPaise: 5000 });
    await Promise.all(Array.from({ length: 8 }, () => settleDues('ops', pilot.id, 1000, undefined, 'dues-req-0001')));
    expect((await PilotWallet.findOne({ pilotId: pilot.id }))!.duesPaise).toBe(4000);
    expect(await LedgerEntry.countDocuments({ pilotId: pilot.id, type: 'dues_settlement' })).toBe(1);

    const settled = await Promise.allSettled(Array.from({ length: 8 }, () => settleDues('ops', pilot.id, 1000)));
    const w = (await PilotWallet.findOne({ pilotId: pilot.id }))!;
    expect(w.duesPaise).toBe(0); // 4000 left, 4 x 1000 applied, the rest found nothing to settle
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(4);
    const rows = await LedgerEntry.find({ pilotId: pilot.id, type: 'dues_settlement' }).lean();
    expect(rows.reduce((s, r) => s + r.amountPaise, 0)).toBe(5000);
  });

  it('the admin dues route takes an idempotencyKey', async () => {
    const pilot = await newPilot({}, false);
    await PilotWallet.create({ pilotId: pilot.id, duesPaise: 3000 });
    const admin = await adminToken();
    const body = { amountPaise: 1000, idempotencyKey: 'admin-key-0001' };
    const a = await api('POST', `/admin/pilots/${pilot.id}/dues/settle`, { token: admin, body });
    const b = await api('POST', `/admin/pilots/${pilot.id}/dues/settle`, { token: admin, body });
    expect([a.status, b.status]).toEqual([200, 200]);
    expect((await PilotWallet.findOne({ pilotId: pilot.id }))!.duesPaise).toBe(2000);
  });
});

describe('requestPayout service guard', () => {
  it('rejects non-positive / fractional amounts', async () => {
    const pilot = await newPilot({}, false);
    await expect(requestPayout(pilot.id, 0)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(requestPayout(String(new Types.ObjectId()), 100)).rejects.toMatchObject({ code: 'PAYOUT_DESTINATION_MISSING' });
  });
});
