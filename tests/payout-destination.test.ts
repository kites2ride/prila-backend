import { describe, expect, it } from 'vitest';
import { payoutSchema } from '../src/modules/kyc/payout.js';
import { PayoutRequest, PilotWallet } from '../src/modules/ledger/model.js';
import { call, newPilot } from './flow.js';
import { setupTestApp } from './helpers.js';

setupTestApp();

describe('payout destination is locked to the saved KYC payout', () => {
  it('no saved destination -> 400 PAYOUT_DESTINATION_MISSING', async () => {
    const pilot = await newPilot({}, false);
    await PilotWallet.create({ pilotId: pilot.id, balancePaise: 5000 });
    const res = await call(pilot.token, 'POST', '/pilot/payouts', { amountPaise: 1000 });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('PAYOUT_DESTINATION_MISSING');
    expect(await PayoutRequest.countDocuments({ pilotId: pilot.id })).toBe(0);
  });

  it('ignores upiId / method from the body and pays the saved UPI', async () => {
    const pilot = await newPilot({}, false);
    await PilotWallet.create({ pilotId: pilot.id, balancePaise: 5000 });
    expect((await call(pilot.token, 'PUT', '/pilot/payout', { method: 'upi', upiId: 'Ravi.K@OKAxis' })).statusCode).toBe(200);
    const res = await call(pilot.token, 'POST', '/pilot/payouts', { amountPaise: 1000, method: 'bank', upiId: 'attacker@evilbank' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain('attacker');
    expect(res.json().data).toMatchObject({ method: 'upi', upiId: 'ravi.k@okaxis', amountPaise: 1000 });
    const stored = await PayoutRequest.findOne({ pilotId: pilot.id }).lean();
    expect(stored).toMatchObject({ method: 'upi', upiId: 'ravi.k@okaxis' });
  });

  it('snapshots a saved bank account without ever exposing the account number', async () => {
    const pilot = await newPilot({}, false);
    await PilotWallet.create({ pilotId: pilot.id, balancePaise: 5000 });
    const saved = await call(pilot.token, 'PUT', '/pilot/payout', {
      method: 'bank', holderName: 'Ravi Kumar', accountNumber: '123456789012', confirmAccountNumber: '123456789012', ifsc: 'SBIN0001234',
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const res = await call(pilot.token, 'POST', '/pilot/payouts', { amountPaise: 2000, upiId: 'x@y' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain('123456789012');
    expect(res.json().data).toMatchObject({ method: 'bank', accountLast4: '9012', ifsc: 'SBIN0001234' });
    expect(JSON.stringify(await PayoutRequest.findOne({ pilotId: pilot.id }).lean())).not.toContain('123456789012');
  });

  it('strict UPI format on the KYC payout form', async () => {
    const pilot = await newPilot({}, false);
    const put = (upiId: string) => call(pilot.token, 'PUT', '/pilot/payout', { method: 'upi', upiId });
    // (the route is rate limited, so the full matrix runs against the schema; HTTP gets one good + one bad)
    expect((await put('name@upi')).statusCode).toBe(200);
    expect((await put('x@upi')).statusCode).toBe(400);
    const parse = (upiId: string) => payoutSchema.safeParse({ method: 'upi', upiId }).success;
    for (const good of ['name@upi', 'a.b-c_d@okhdfcbank', 'ab@ptyes', 'NAME@UPI']) expect(parse(good), good).toBe(true);
    for (const bad of ['x@upi', 'name@u', 'na me@upi', 'name@up1', 'name@@upi', '@upi', 'name@', 'a/b@upi', 'name@upi.com', `${'a'.repeat(257)}@upi`]) {
      expect(parse(bad), bad).toBe(false);
    }
  });
});
