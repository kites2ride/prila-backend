import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminAuditLog } from '../src/modules/app/model.js';
import { LedgerEntry, PayoutRequest, PilotWallet } from '../src/modules/ledger/model.js';
import { getWallet, processPayout } from '../src/modules/ledger/service.js';
import { call, newPilot } from './flow.js';
import { setupTestApp } from './helpers.js';
import { adminToken, api } from './security/util.js';

setupTestApp();
afterEach(() => void vi.restoreAllMocks());

const REF = 'UTR/2026-0001';
const START = 10_000;
const AMOUNT = 8_000;

/** A pilot with ₹100 who asked for ₹80. */
async function requested() {
  const pilot = await newPilot({ payout: { method: 'upi', upiId: 'ravi@okaxis', updatedAt: new Date() } }, false);
  await PilotWallet.create({ pilotId: pilot.id, balancePaise: START });
  const res = await call(pilot.token, 'POST', '/pilot/payouts', { amountPaise: AMOUNT });
  expect(res.statusCode, res.body).toBe(200);
  return { pilot, id: res.json().data.id as string };
}
const balance = async (pilotId: string) => (await PilotWallet.findOne({ pilotId }).lean())!.balancePaise;
const markers = async (pilotId: string) =>
  ((await PilotWallet.findOne({ pilotId }).select('+payoutDebits').lean())!.payoutDebits ?? []).map((d) => d.state);
const ledgerRows = (pilotId: string) => LedgerEntry.find({ pilotId, type: 'payout' }).lean();
const audits = (action: string) => AdminAuditLog.find({ action }).lean();
const pay = (id: string, actor = 'payer@prila', ref = REF) => processPayout(actor, id, 'pay', undefined, ref);
const reject = (id: string, actor = 'ops@prila') => processPayout(actor, id, 'reject', 'Wrong account');
type Methods = Record<string, (...a: unknown[]) => unknown>;
/** The process dies at the next call of this database method. */
const crashAt = (model: object, method: string) =>
  vi.spyOn(model as Methods, method).mockImplementationOnce(() => {
    throw new Error('crash');
  });
/** Runs `other` to completion right before the next call of this database method. */
const interleaveAt = (model: object, method: string, other: () => Promise<unknown>) => {
  const real = (model as Methods)[method]!.bind(model);
  vi.spyOn(model as Methods, method).mockImplementationOnce(async (...args: unknown[]) => {
    await other();
    return real(...args);
  });
};
const backdate = (id: string) => PayoutRequest.updateOne({ _id: id }, { $set: { processedAt: new Date(Date.now() - 120_000) } });

describe('"Mark paid" moves the money exactly once', () => {
  it('crash after the debit, then a retry: finishes without a second debit and without a balance check', async () => {
    const { pilot, id } = await requested();
    crashAt(PayoutRequest, 'findOneAndUpdate');
    await expect(pay(id)).rejects.toThrow('crash');
    expect(await balance(pilot.id)).toBe(START - AMOUNT);
    expect((await PayoutRequest.findById(id))!.status).toBe('requested');

    // The pilot can not turn the half-paid payout into a second one, and is told the real reason.
    expect((await call(pilot.token, 'POST', '/pilot/payouts', { amountPaise: AMOUNT })).json().error.code).toBe('PAYOUT_PENDING');
    // More than 500 rides later the marker is still there.
    await PilotWallet.updateOne({ pilotId: pilot.id }, { $set: { settledRides: Array.from({ length: 500 }, (_, i) => `r${i}`) } });

    expect(await pay(id)).toMatchObject({ status: 'paid', paymentRef: REF });
    expect(await balance(pilot.id)).toBe(START - AMOUNT);
    expect((await ledgerRows(pilot.id)).map((r) => r.amountPaise)).toEqual([-AMOUNT]);
    expect(await audits('payout.pay')).toHaveLength(1);
    expect(await markers(pilot.id)).toEqual(['settled']);
  });

  it('crash after the debit, then reject: the debit comes back once and nothing can take it again', async () => {
    const { pilot, id } = await requested();
    crashAt(PayoutRequest, 'findOneAndUpdate');
    await expect(pay(id)).rejects.toThrow('crash');
    expect((await reject(id)).status).toBe('rejected');
    expect(await balance(pilot.id)).toBe(START);
    await expect(reject(id)).rejects.toMatchObject({ code: 'INVALID_STATE', statusCode: 409 });
    await expect(pay(id)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(await balance(pilot.id)).toBe(START);
    expect(await ledgerRows(pilot.id)).toHaveLength(0);
    expect(await markers(pilot.id)).toEqual(['void']);
  });

  it.each(['retried reject', 'opening the wallet'])('reject that dies before the refund is completed by: %s', async (how) => {
    const { pilot, id } = await requested();
    crashAt(PayoutRequest, 'findOneAndUpdate');
    await expect(pay(id)).rejects.toThrow('crash');
    crashAt(PilotWallet, 'updateOne');
    await expect(reject(id)).rejects.toThrow('crash');
    expect(await balance(pilot.id)).toBe(START - AMOUNT); // rejected, but the money is not back yet
    if (how === 'retried reject') {
      await expect(reject(id)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    } else {
      expect((await getWallet(pilot.id)).balancePaise).toBe(START - AMOUNT); // that call could still be running
      await backdate(id);
      expect((await getWallet(pilot.id)).balancePaise).toBe(START);
      await getWallet(pilot.id);
    }
    expect(await balance(pilot.id)).toBe(START);
    expect(await audits('payout.reject')).toHaveLength(1);
  });

  it('concurrent pays: one wins, the loser does not refund the debit the winner stands on', async () => {
    const { pilot, id } = await requested();
    // The first call has debited and is about to close; the second finds the debit, closes, and wins.
    interleaveAt(PayoutRequest, 'findOneAndUpdate', () => pay(id, 'second@prila', 'UTR-SECOND'));
    await expect(pay(id, 'first@prila', 'UTR-FIRST')).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(await PayoutRequest.findById(id).lean()).toMatchObject({ status: 'paid', paidBy: 'second@prila', paymentRef: 'UTR-SECOND' });
    expect(await balance(pilot.id)).toBe(START - AMOUNT);
    expect(await ledgerRows(pilot.id)).toHaveLength(1);
    expect((await audits('payout.pay')).map((a) => a.actor)).toEqual(['second@prila']);
  });

  it.each(['at once', 'staggered', 'one after another'])('the browser resends one pay request, copies arriving %s: paid once', async (how) => {
    const { pilot, id } = await requested();
    const admin = await adminToken();
    const send = (paymentRef = REF) => api('POST', `/admin/payouts/${id}/process`, { token: admin, body: { action: 'pay', paymentRef } });
    const res: Awaited<ReturnType<typeof send>>[] = [];
    if (how === 'one after another') for (let i = 0; i < 5; i++) res.push(await send());
    else {
      const gap = how === 'staggered' ? 4 : 0;
      res.push(...(await Promise.all(Array.from({ length: 5 }, (_, i) => new Promise((r) => setTimeout(r, i * gap)).then(() => send())))));
    }
    expect(res.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409]);
    expect(res.find((r) => r.status === 200)!.body.data).toMatchObject({ status: 'paid', paymentRef: REF });
    for (const r of res.filter((x) => x.status === 409)) expect(r.body.error).toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining(REF) });

    const late = await send('UTR-DIFFERENT');
    expect(late.status).toBe(409);
    expect(late.body.error.message).toContain(REF);
    expect(await PayoutRequest.findById(id).lean()).toMatchObject({ status: 'paid', paymentRef: REF });
    expect(await balance(pilot.id)).toBe(START - AMOUNT);
    expect(await ledgerRows(pilot.id)).toHaveLength(1);
    const rows = await audits('payout.pay');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.meta).toMatchObject({ paymentRef: REF });
    expect(await markers(pilot.id)).toEqual(['settled']);
  });

  it('pay loses to a reject that lands after the debit: refunded once', async () => {
    const { pilot, id } = await requested();
    interleaveAt(PayoutRequest, 'findOneAndUpdate', () => reject(id));
    await expect(pay(id)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect((await PayoutRequest.findById(id))!.status).toBe('rejected');
    expect(await balance(pilot.id)).toBe(START);
    expect(await ledgerRows(pilot.id)).toHaveLength(0);
  });

  it('a slow pay that read the payout before the reject can no longer debit', async () => {
    const { pilot, id } = await requested();
    interleaveAt(PilotWallet, 'findOneAndUpdate', () => reject(id));
    await expect(pay(id)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(await balance(pilot.id)).toBe(START);
    expect(await markers(pilot.id)).toEqual(['void']);
  });

  it('reject loses to a pay that closed first: no refund', async () => {
    const { pilot, id } = await requested();
    interleaveAt(PayoutRequest, 'findOneAndUpdate', () => pay(id));
    await expect(reject(id)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect((await PayoutRequest.findById(id))!.status).toBe('paid');
    expect(await balance(pilot.id)).toBe(START - AMOUNT);
    expect(await audits('payout.reject')).toHaveLength(0);
  });

  it('pays and rejects all at once: one outcome, and wallet, ledger and audit agree with it', async () => {
    for (let round = 0; round < 8; round++) {
      const { pilot, id } = await requested();
      const calls = Array.from({ length: 6 }, (_, i) => ((i + round) % 2 ? pay(id, `p${i}`) : reject(id, `r${i}`)));
      const res = await Promise.allSettled(calls);
      expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const paid = (await PayoutRequest.findById(id))!.status === 'paid';
      expect(await balance(pilot.id)).toBe(paid ? START - AMOUNT : START);
      expect(await ledgerRows(pilot.id)).toHaveLength(paid ? 1 : 0);
      expect(await AdminAuditLog.find({ 'meta.payoutId': id }).distinct('action')).toEqual([paid ? 'payout.pay' : 'payout.reject']);
      expect(await AdminAuditLog.countDocuments({ 'meta.payoutId': id })).toBe(1);
    }
  });

  it.each([
    ['ledger row', LedgerEntry],
    ['audit row', AdminAuditLog],
  ])('crash before the %s: a retry adds what is missing, moves no money and answers 409', async (_name, model) => {
    const { pilot, id } = await requested();
    crashAt(model, 'create');
    await expect(pay(id)).rejects.toThrow('crash');
    expect((await PayoutRequest.findById(id))!.status).toBe('paid');
    const again = pay(id, 'other@prila', 'UTR-OTHER');
    await expect(again).rejects.toMatchObject({ code: 'INVALID_STATE', statusCode: 409 });
    await expect(again).rejects.toThrow(/already marked paid \(reference UTR\/2026-0001\)/);
    expect(await balance(pilot.id)).toBe(START - AMOUNT);
    expect(await ledgerRows(pilot.id)).toHaveLength(1);
    const [row, ...more] = await audits('payout.pay');
    expect(more).toHaveLength(0);
    expect(row).toMatchObject({ actor: 'payer@prila', meta: { paymentRef: REF } }); // the real payer, not the retrying admin
    expect((await PayoutRequest.findById(id))!.paidBy).toBe('payer@prila');
  });

  it('a payout paid before the audit trail existed gets no invented audit row', async () => {
    const { pilot, id } = await requested();
    await PayoutRequest.updateOne({ _id: id }, { $set: { status: 'paid', isOpen: false, processedBy: 'old@prila', processedAt: new Date() } });
    await expect(pay(id)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(await balance(pilot.id)).toBe(START);
    expect(await AdminAuditLog.countDocuments({ key: 'payout' })).toBe(0);
  });
});

describe('payout audit trail and bank reference', () => {
  const process = (token: string, id: string, body: object) => api('POST', `/admin/payouts/${id}/process`, { token, body });

  it('pay needs a valid paymentRef; other actions ignore it', async () => {
    const { pilot, id } = await requested();
    const admin = await adminToken();
    for (const paymentRef of [undefined, '', 'short', 'has space 123', 'x'.repeat(41), 'UTR1234;DROP', 123456789]) {
      const res = await process(admin, id, { action: 'pay', paymentRef });
      expect(res.status, String(paymentRef)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(await balance(pilot.id)).toBe(START);
    const approved = await process(admin, id, { action: 'approve', paymentRef: '?' });
    expect(approved.status).toBe(200);
    expect(approved.body.data).not.toHaveProperty('paymentRef');
    const paid = await process(admin, id, { action: 'pay', paymentRef: `  ${REF}  ` });
    expect(paid.status, paid.raw).toBe(200);
    expect(paid.body.data.paymentRef).toBe(REF);
  });

  it('keeps the approver apart from the payer and audits both', async () => {
    const { pilot, id } = await requested();
    await processPayout('approver@prila', id, 'approve', 'KYC checked');
    await processPayout('payer@prila', id, 'pay', undefined, REF);
    const doc = (await PayoutRequest.findById(id).lean())!;
    expect(doc).toMatchObject({ approvedBy: 'approver@prila', paidBy: 'payer@prila', processedBy: 'payer@prila', paymentRef: REF });
    expect(doc.approvedAt).toBeInstanceOf(Date);
    expect(doc.paidAt).toEqual(doc.processedAt);

    const meta = { payoutId: id, pilotId: pilot.id, amountPaise: AMOUNT };
    const [approve] = await audits('payout.approve');
    expect(approve).toMatchObject({ actor: 'approver@prila', key: 'payout', before: { status: 'requested' }, after: { status: 'approved' } });
    expect(approve!.meta).toEqual({ ...meta, adminNote: 'KYC checked' });
    const [paid] = await audits('payout.pay');
    expect(paid).toMatchObject({ actor: 'payer@prila', before: { status: 'approved' }, after: { status: 'paid' } });
    expect(paid!.meta).toEqual({ ...meta, paymentRef: REF });
    expect(await AdminAuditLog.countDocuments({ key: 'payout' })).toBe(2);
  });

  it('audits a reject with its note; a direct pay leaves the approver unset', async () => {
    const a = await requested();
    await reject(a.id);
    const [row] = await audits('payout.reject');
    expect(row).toMatchObject({ actor: 'ops@prila', before: { status: 'requested' }, after: { status: 'rejected' }, meta: { amountPaise: AMOUNT, adminNote: 'Wrong account' } });
    const b = await requested();
    const paid = await pay(b.id);
    expect(paid.paidBy).toBe('payer@prila');
    expect(paid.approvedBy).toBeUndefined();
    expect((await audits('payout.pay'))[0]!.before).toEqual({ status: 'requested' });
  });

  it('a failed audit write is reported, and a later action still adds the approval row', async () => {
    const { id } = await requested();
    crashAt(AdminAuditLog, 'create');
    await expect(processPayout('approver@prila', id, 'approve')).rejects.toThrow('crash');
    expect(await audits('payout.approve')).toHaveLength(0);
    await pay(id);
    expect((await audits('payout.approve')).map((r) => r.actor)).toEqual(['approver@prila']);
  });

  it('approved before this field existed: paying moves the old approver to approvedBy', async () => {
    const { id } = await requested();
    await PayoutRequest.updateOne({ _id: id }, { $set: { status: 'approved', processedBy: 'old-approver@prila' } });
    expect(await pay(id)).toMatchObject({ approvedBy: 'old-approver@prila', paidBy: 'payer@prila' });
    expect(await audits('payout.approve')).toHaveLength(0); // when it was approved is unknown: nothing invented
  });

  it('the admin list shows the new fields (absent on old rows); the pilot never sees them', async () => {
    const { pilot, id } = await requested();
    await processPayout('approver@prila', id, 'approve');
    await pay(id);
    await PayoutRequest.create([
      { pilotId: pilot.id, amountPaise: 100, status: 'paid', processedBy: 'old@prila' },
      { pilotId: pilot.id, amountPaise: 200, status: 'rejected', processedBy: 'old@prila' },
    ]);
    const list = await api('GET', '/admin/payouts', { token: await adminToken() });
    const rows = list.body.data.items as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.id === id)).toMatchObject({ approvedBy: 'approver@prila', paidBy: 'payer@prila', paymentRef: REF });
    expect(rows.find((r) => r.amountPaise === 100)).not.toHaveProperty('paidBy');

    const mine = await call(pilot.token, 'GET', '/pilot/payouts');
    expect(mine.json().data.items).toHaveLength(3);
    expect(mine.body).not.toMatch(/@prila|approved(By|At)|paid(By|At)|paymentRef|previousStatus|processedBy/);
    expect(mine.body).not.toContain(REF);
  });
});
