import { beforeEach, describe, expect, it } from 'vitest';
import { configCache } from '../src/lib/cache.js';
import { AdminAuditLog, ConfigSingleton, FareRule } from '../src/modules/app/model.js';
import { LedgerEntry, PilotWallet } from '../src/modules/ledger/model.js';
import { estimatePilotNetPaise } from '../src/modules/ledger/service.js';
import { Ride } from '../src/modules/rides/model.js';
import { setupTestApp } from './helpers.js';
import { call, completeRide, DROP, estimateAndBook, newPilot, newRider, nextSeq, PICKUP, seedRideDoc, setFare } from './flow.js';
import { adminToken, api } from './security/util.js';

/** Late-cancel fees collected with the next trip (rides/cancelDues.ts), behind the admin switch `collectCancelFees`. */
setupTestApp();

const FARE = 10000;
const FEE = 2000;
type Person = { id: string; token: string };

async function collect(on: boolean) {
  await ConfigSingleton.updateOne({ key: 'app_config_customer' }, { $set: { 'value.collectCancelFees': on } });
  configCache.clear();
}
beforeEach(async () => {
  await setFare();
  await FareRule.updateMany({}, { $set: { cancellationFeePaise: FEE } });
  await collect(true);
});

/** A ride the rider cancels long after the pilot accepted: the fee applies. */
async function lateCancel(rider: Person) {
  const pilot = await newPilot();
  const ride = await seedRideDoc({
    riderId: rider.id, pilotId: pilot.id, status: 'pilot_arriving', paymentStatus: 'unpaid',
    fare: { totalPaise: FARE, cancellationFeePaise: FEE },
    timeline: [{ at: new Date(Date.now() - 10 * 60_000), to: 'pilot_assigned', actor: 'pilot' }],
  });
  const res = await call(rider.token, 'POST', `/rides/${ride._id}/cancel`, { reasonCode: 'PLAN_CHANGED' });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().data.cancellationFeePaise).toBe(FEE);
  return String(ride._id);
}
async function booked(rider: Person) {
  const res = await estimateAndBook(rider);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().data as { id: string; fareTotalPaise: number; startOtp: string; fare: { totalPaise: number; cancelDuesPaise?: number } };
}
async function drive(pilot: Person, ride: { id: string; startOtp: string }) {
  expect((await call(pilot.token, 'POST', `/pilot/rides/${ride.id}/accept`, { idempotencyKey: `acc-${nextSeq()}-dues` })).statusCode).toBe(200);
  expect((await call(pilot.token, 'POST', `/pilot/rides/${ride.id}/arrived`)).statusCode).toBe(200);
  const st = await call(pilot.token, 'POST', `/pilot/rides/${ride.id}/start`, { otp: ride.startOtp, idempotencyKey: `st-${nextSeq()}-dues` });
  expect(st.statusCode, st.body).toBe(200);
}
const estimate = async (rider: Person) =>
  (await call(rider.token, 'POST', '/rides/estimate', { serviceType: 'bike', pickup: PICKUP, drop: DROP })).json().data as { cancelDuesPaise: number; fare: { totalPaise: number } };
const feeOf = (id: string) => Ride.findById(id).select('cancelFeeStatus cancelFeeRideId').lean();

describe('late-cancel fee on the next trip', () => {
  it('switch off: the fee is recorded as before, but never becomes due and never reaches a fare', async () => {
    await collect(false);
    const rider = await newRider();
    const cancelled = await lateCancel(rider);
    expect((await feeOf(cancelled))?.cancelFeeStatus).toBeUndefined();
    await collect(true); // turning it on later does not charge the past
    expect((await estimate(rider)).cancelDuesPaise).toBe(0);
    expect((await booked(rider)).fareTotalPaise).toBe(FARE);
  });

  it('is announced by the estimate, added to the fare, and goes to Prila: the pilot earns the same as without it', async () => {
    const rider = await newRider();
    const cancelled = await lateCancel(rider);
    const est = await estimate(rider);
    expect(est).toMatchObject({ cancelDuesPaise: FEE, fare: { totalPaise: FARE } });

    const pilot = await newPilot();
    const ride = await booked(rider);
    expect(ride.fareTotalPaise).toBe(FARE + FEE);
    expect(ride.fare).toMatchObject({ totalPaise: FARE + FEE, cancelDuesPaise: FEE });
    expect(String((await feeOf(cancelled))?.cancelFeeRideId)).toBe(ride.id);
    const offered = await estimatePilotNetPaise((await Ride.findById(ride.id).lean())!);

    await drive(pilot, ride);
    expect((await completeRide(pilot, ride.id, { collectedCash: true })).statusCode).toBe(200);

    const done = (await Ride.findById(ride.id))!;
    expect(done.pilotNetPaise).toBe(offered);
    expect(done.pilotNetPaise! + done.commissionPaise!).toBe(FARE); // the fee is in neither
    expect(done.platformRevenuePaise).toBe(done.commissionPaise);
    const wallet = (await PilotWallet.findOne({ pilotId: pilot.id }))!;
    expect(wallet.duesPaise).toBe(done.commissionPaise! + FEE); // the pilot holds the cash
    expect(wallet.lifetimeGrossPaise).toBe(FARE);
    expect((await feeOf(cancelled))?.cancelFeeStatus).toBe('collected');
    const row = await LedgerEntry.findOne({ type: 'cancellation_fee', rideId: ride.id });
    expect(row).toMatchObject({ party: 'platform', amountPaise: FEE });
    expect(row!.pilotId).toBeUndefined(); // never listed among the pilot's own transactions

    // Once only.
    await completeRide(pilot, ride.id, { collectedCash: true });
    expect((await PilotWallet.findOne({ pilotId: pilot.id }))!.duesPaise).toBe(done.commissionPaise! + FEE);
    expect((await estimate(rider)).cancelDuesPaise).toBe(0);
  });

  it('follows the rider when the next ride does not happen', async () => {
    const rider = await newRider();
    await lateCancel(rider);
    const first = await booked(rider);
    expect((await estimate(rider)).cancelDuesPaise).toBe(0); // already in the live ride
    expect((await call(rider.token, 'POST', `/rides/${first.id}/cancel`, { reasonCode: 'PLAN_CHANGED' })).statusCode).toBe(200); // free: no pilot yet
    expect((await estimate(rider)).cancelDuesPaise).toBe(FEE);
    expect((await booked(rider)).fareTotalPaise).toBe(FARE + FEE);
  });

  it('a re-opened search does not charge a fee another ride has collected meanwhile', async () => {
    const rider = await newRider();
    const cancelled = await lateCancel(rider);
    const ride = await booked(rider);
    await Ride.updateOne({ _id: ride.id }, { $set: { status: 'no_pilot_found' } });
    await Ride.updateOne({ _id: cancelled }, { $set: { cancelFeeStatus: 'collected', cancelFeeRideId: null } });
    const res = await call(rider.token, 'POST', `/rides/${ride.id}/boost`, { boostPaise: 1000 });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.fareTotalPaise).toBe(FARE + 1000);
  });

  it('parallel bookings bill the fee once', async () => {
    const rider = await newRider();
    await lateCancel(rider);
    const res = await Promise.all([estimateAndBook(rider), estimateAndBook(rider), estimateAndBook(rider)]);
    const won = res.filter((r) => r.statusCode === 200);
    expect(won).toHaveLength(1);
    const live = (await Ride.findOne({ riderId: rider.id, isActive: true }))!;
    const billed = await Ride.countDocuments({ riderId: rider.id, cancelFeeStatus: 'billed', cancelFeeRideId: live._id });
    expect(live.fareTotalPaise).toBe(FARE + billed * FEE); // in the fare exactly when it is billed on that ride
  });

  it.each([
    ['collected', 'collected', 1],
    ['waived', 'due', 0],
  ] as const)('cash not collected, ops says %s: the fee ends up %s', async (outcome, status, rows) => {
    const rider = await newRider();
    const cancelled = await lateCancel(rider);
    const pilot = await newPilot();
    const ride = await booked(rider);
    await drive(pilot, ride);
    expect((await completeRide(pilot, ride.id, { collectedCash: false, notCollectedReason: 'rider_refused' })).statusCode).toBe(200);
    const held = (await PilotWallet.findOne({ pilotId: pilot.id }))!;
    expect(held.duesPaise).toBe(0);
    expect((await feeOf(cancelled))?.cancelFeeStatus).toBe('billed');

    const token = await adminToken();
    const res = await api('POST', `/admin/rides/${ride.id}/payment-issue/resolve`, { token, body: { note: 'called the rider', outcome } });
    expect(res.status, res.raw).toBe(200);
    expect((await feeOf(cancelled))?.cancelFeeStatus).toBe(status);
    expect(await LedgerEntry.countDocuments({ type: 'cancellation_fee', rideId: ride.id })).toBe(rows);
    const wallet = (await PilotWallet.findOne({ pilotId: pilot.id }))!;
    expect(wallet.disputedDuesPaise).toBe(0);
    expect(wallet.duesPaise).toBe(outcome === 'collected' ? held.disputedDuesPaise : 0);
  });
});

describe('admin waives the fee', () => {
  it('clears it with an audit row; not while it is part of a live trip', async () => {
    const token = await adminToken();
    const rider = await newRider();
    const cancelled = await lateCancel(rider);
    const waive = () => api('POST', `/admin/rides/${cancelled}/cancel-fee/waive`, { token, body: { note: 'app froze' } });

    const live = await booked(rider);
    expect((await waive()).status).toBe(409);
    await call(rider.token, 'POST', `/rides/${live.id}/cancel`, { reasonCode: 'PLAN_CHANGED' });

    const res = await waive();
    expect(res.status, res.raw).toBe(200);
    expect(res.body.data.cancelFeeStatus).toBe('waived');
    expect((await waive()).status).toBe(200); // double click
    expect(await AdminAuditLog.countDocuments({ action: 'ride.cancel_fee_waive', 'meta.rideId': cancelled })).toBe(1);
    expect((await estimate(rider)).cancelDuesPaise).toBe(0);
    expect((await api('POST', `/admin/rides/${cancelled}/cancel-fee/waive`, { token: rider.token, body: { note: 'please' } })).status).toBe(403);
  });

  it('the pilot of a cancelled ride is never shown the fee as earnings', async () => {
    const rider = await newRider();
    const cancelled = await lateCancel(rider);
    const pilotId = String((await Ride.findById(cancelled))!.pilotId);
    const { app } = await import('./helpers.js');
    const token = app.jwt.sign({ sub: pilotId, typ: 'pilot' });
    const res = await call(token, 'GET', `/pilot/rides/${cancelled}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.cancellationFeePaise).toBe(0);
    expect(res.json().data.cancelFeeStatus).toBeUndefined();
  });
});
