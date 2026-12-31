import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminAuditLog } from '../src/modules/app/model.js';
import { LedgerEntry, PilotWallet } from '../src/modules/ledger/model.js';
import { resolveDisputedDues } from '../src/modules/ledger/service.js';
import { Ride } from '../src/modules/rides/model.js';
import { resolvePaymentIssue } from '../src/modules/rides/service.js';
import { call, completeRide, newPilot, newRider, runRide, seedRideDoc } from './flow.js';
import { setupTestApp } from './helpers.js';
import { adminToken, api } from './security/util.js';

setupTestApp();
afterEach(() => void vi.restoreAllMocks());

const HELD = 1500; // 15% of Rs 100

async function disputedRide() {
  const rider = await newRider();
  const pilot = await newPilot();
  const { rideId } = await runRide(rider, pilot);
  expect((await completeRide(pilot, rideId, { collectedCash: false, notCollectedReason: 'rider_refused' })).statusCode).toBe(200);
  return { rider, pilot, rideId };
}
const wallet = async (pilotId: string) => (await PilotWallet.findOne({ pilotId }).lean())!;
const audits = () => AdminAuditLog.find({ action: 'payment_issue.resolve' }).lean();
const issue = async (rideId: string) => (await Ride.findById(rideId).lean())!.paymentIssue!;

describe('closing a "cash not collected" issue', () => {
  it('a failed audit write is reported, the issue stays open, and resolving again completes it once', async () => {
    const { pilot, rideId } = await disputedRide();
    const admin = await adminToken();
    const resolve = () => api('POST', `/admin/rides/${rideId}/payment-issue/resolve`, { token: admin, body: { note: 'sender paid', outcome: 'collected' } });
    vi.spyOn(AdminAuditLog, 'create').mockRejectedValueOnce(new Error('audit down') as never);
    expect((await resolve()).status).toBe(500);
    expect((await issue(rideId)).resolvedAt).toBeUndefined();
    const detail = await api('GET', `/admin/rides/${rideId}`, { token: admin });
    expect(detail.body.data.paymentIssue.disputedPaise).toBe(HELD); // same as resolving now records

    expect((await resolve()).status).toBe(200);
    expect(await wallet(pilot.id)).toMatchObject({ duesPaise: HELD, disputedDuesPaise: 0 }); // moved once
    expect(await issue(rideId)).toMatchObject({ outcome: 'collected', disputedPaise: HELD });
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.meta).toMatchObject({ rideId, outcome: 'collected', disputedPaise: HELD });
    expect((await resolve()).status).toBe(404);
  });

  it.each(['collected', 'waived'] as const)('money already moved as %s: the other outcome is refused and nothing is recorded for it', async (moved) => {
    const { pilot, rideId } = await disputedRide();
    const other = moved === 'collected' ? 'waived' : 'collected';
    // The first admin's call dies right after the wallet update: only the marker on the wallet knows the outcome.
    vi.spyOn(LedgerEntry, 'create').mockRejectedValueOnce(new Error('crash') as never);
    await expect(resolvePaymentIssue('a@prila', rideId, 'first', moved)).rejects.toThrow('crash');
    await expect(resolvePaymentIssue('b@prila', rideId, 'second', other)).rejects.toMatchObject({
      code: 'PAYMENT_ISSUE_CONFLICT',
      statusCode: 409,
      details: { outcome: moved },
    });
    expect(await audits()).toHaveLength(0);
    await resolvePaymentIssue('b@prila', rideId, 'agreed', moved);
    expect(await wallet(pilot.id)).toMatchObject({ duesPaise: moved === 'collected' ? HELD : 0, disputedDuesPaise: 0 });
    expect(await issue(rideId)).toMatchObject({ outcome: moved, disputedPaise: HELD, resolvedBy: 'b@prila' });
    expect((await audits()).map((r) => r.after)).toEqual([{ resolved: true, outcome: moved }]);
    expect((await LedgerEntry.findOne({ rideId, type: 'dues_dispute_resolution' }).lean())!.meta).toMatchObject({ outcome: moved });
  });

  it('two admins at once with different outcomes: wallet, ride, ledger and audit all tell the same story', async () => {
    for (let round = 0; round < 4; round++) {
      const { pilot, rideId } = await disputedRide();
      const res = await Promise.allSettled([
        resolvePaymentIssue('a@prila', rideId, 'paid', 'collected'),
        resolvePaymentIssue('b@prila', rideId, 'refused', 'waived'),
      ]);
      expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const collected = (await wallet(pilot.id)).duesPaise === HELD;
      const outcome = collected ? 'collected' : 'waived';
      const actor = collected ? 'a@prila' : 'b@prila';
      expect((await wallet(pilot.id)).disputedDuesPaise).toBe(0);
      expect(await issue(rideId)).toMatchObject({ outcome, resolvedBy: actor, disputedPaise: HELD });
      expect((await LedgerEntry.findOne({ rideId, type: 'dues_dispute_resolution' }).lean())!.meta).toMatchObject({ outcome });
      const rows = await AdminAuditLog.find({ 'meta.rideId': rideId }).lean();
      expect(rows.map((r) => [r.actor, (r.meta as { outcome: string }).outcome])).toEqual([[actor, outcome]]);
    }
  });
});

describe('paymentIssue.disputedPaise', () => {
  it('open issue: only the admin ride detail has it, and it is exactly what resolving moves', async () => {
    const { rider, pilot, rideId } = await disputedRide();
    const admin = await adminToken();
    const detail = await api('GET', `/admin/rides/${rideId}`, { token: admin });
    expect(detail.body.data.paymentIssue).toMatchObject({ code: 'rider_refused', disputedPaise: HELD });
    expect(await resolveDisputedDues('ops', rideId, 'collected')).toBe(HELD);

    await resolvePaymentIssue('ops@prila', rideId, 'internal note', 'collected');
    expect((await api('GET', `/admin/rides/${rideId}`, { token: admin })).body.data.paymentIssue).toMatchObject({ disputedPaise: HELD, outcome: 'collected' });
    for (const res of [await call(rider.token, 'GET', `/rides/${rideId}`), await call(pilot.token, 'GET', `/pilot/rides/${rideId}`)]) {
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data.paymentIssue.code).toBe('rider_refused');
      expect(res.body).not.toMatch(/disputedPaise|ops@prila|internal note|resolvedBy/);
    }
  });

  it('is 0 when nothing is held, and null-issue rides are unchanged', async () => {
    const rider = await newRider();
    const pilot = await newPilot({}, false);
    const admin = await adminToken();
    // Coupon bigger than the commission: Prila owes the pilot, so there are no dues to dispute.
    const ride = await seedRideDoc({
      riderId: rider.id, pilotId: pilot.id, paymentStatus: 'unpaid', discountPaise: 5000,
      paymentIssue: { code: 'other', at: new Date() },
    });
    expect((await api('GET', `/admin/rides/${String(ride._id)}`, { token: admin })).body.data.paymentIssue.disputedPaise).toBe(0);
    expect(await resolveDisputedDues('ops', String(ride._id), 'collected')).toBe(0);
    const plain = await seedRideDoc({ riderId: rider.id, pilotId: pilot.id });
    expect((await api('GET', `/admin/rides/${String(plain._id)}`, { token: admin })).body.data.paymentIssue).toBeNull();
  });

  it('a ride whose settlement never ran: the detail still shows the amount resolving would move', async () => {
    const rider = await newRider();
    const pilot = await newPilot({}, false);
    const ride = await seedRideDoc({ riderId: rider.id, pilotId: pilot.id, paymentStatus: 'unpaid', paymentIssue: { code: 'other', at: new Date() } });
    const shown = (await api('GET', `/admin/rides/${String(ride._id)}`, { token: await adminToken() })).body.data.paymentIssue.disputedPaise;
    expect(shown).toBeGreaterThan(0);
    expect(await resolveDisputedDues('ops', String(ride._id), 'waived')).toBe(shown);
  });
});
