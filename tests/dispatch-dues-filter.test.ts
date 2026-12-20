import { describe, expect, it, vi } from 'vitest';
import { Types } from 'mongoose';
import { findCandidates } from '../src/modules/dispatch/candidates.js';
import { PilotWallet } from '../src/modules/ledger/model.js';
import { settleDues } from '../src/modules/ledger/service.js';
import { Ride } from '../src/modules/rides/model.js';
import { setupTestApp } from './helpers.js';
import { PICKUP, call, estimateAndBook, newPilot, newRider, setFare } from './flow.js';

setupTestApp();

const search = () =>
  findCandidates({ pickupLat: PICKUP.lat, pickupLng: PICKUP.lng, serviceType: 'bike', excludePilotIds: [] });
const owe = (pilotId: string, duesPaise: number, disputedDuesPaise = 0) =>
  PilotWallet.updateOne({ pilotId: new Types.ObjectId(pilotId) }, { $set: { duesPaise, disputedDuesPaise } }, { upsert: true });

describe('dispatch skips pilots over the cash-dues cap', () => {
  it('excludes an over-limit pilot, keeps an under-limit one (cash + disputed count, cap itself is allowed)', async () => {
    const over = await newPilot();
    const disputed = await newPilot();
    const atCap = await newPilot();
    const ok = await newPilot();
    await owe(over.id, 30001);
    await owe(disputed.id, 20000, 10001);
    await owe(atCap.id, 30000); // same rule as assertDuesWithinCap: only strictly above the cap is blocked
    const ids = (await search()).candidates.map((c) => c.pilotId);
    expect(ids).not.toContain(over.id);
    expect(ids).not.toContain(disputed.id);
    expect(ids).toContain(atCap.id);
    expect(ids).toContain(ok.id);
  });

  it('a pilot who settles dues becomes eligible again', async () => {
    const p = await newPilot();
    await owe(p.id, 50000);
    expect((await search()).candidates.map((c) => c.pilotId)).not.toContain(p.id);
    await settleDues('admin-test', p.id, 40000, 'paid', 'dues-filter-settle-1');
    expect((await search()).candidates.map((c) => c.pilotId)).toContain(p.id);
  });

  it('a booked ride is offered to the under-limit pilot only', async () => {
    await setFare();
    const rider = await newRider();
    const over = await newPilot();
    const ok = await newPilot();
    await owe(over.id, 99999);
    const book = await estimateAndBook(rider);
    expect(book.statusCode, book.body).toBe(200);
    const ride = await Ride.findById(book.json().data.id).lean();
    const offered = (ride?.offeredPilotIds ?? []).map(String);
    expect(offered).toContain(ok.id);
    expect(offered).not.toContain(over.id);
    // and the over-limit pilot is still blocked at accept
    const acc = await call(over.token, 'POST', `/pilot/rides/${book.json().data.id}/accept`, { idempotencyKey: 'dues-filter-acc-1' });
    expect(acc.statusCode).toBe(403);
    await new Promise((r) => setTimeout(r, 300)); // let background dispatch/push work finish before teardown
  });

  it('fails open (does not exclude) when the wallet lookup errors', async () => {
    const p = await newPilot();
    await owe(p.id, 99999);
    const spy = vi.spyOn(PilotWallet, 'find').mockImplementation((() => { throw new Error('db down'); }) as never);
    try {
      expect((await search()).candidates.map((c) => c.pilotId)).toContain(p.id);
    } finally {
      spy.mockRestore();
    }
  });
});
