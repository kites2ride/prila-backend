import { beforeAll, describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { HEAVY_QUERY_MAX_MS } from '../src/lib/db.js';
import { Ride } from '../src/modules/rides/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { app, setupTestApp, DONE_PROFILE } from './helpers.js';

setupTestApp();
beforeAll(async () => {
  await Rider.createIndexes(); // setupTestApp already builds the Pilot and Ride ones
});

const N = 200;
const LIMIT = 20;
const T0 = Date.UTC(2026, 0, 1);
/** Rows 40..159 share one timestamp (a bulk import, a busy second); the others are a minute apart. */
const createdAt = (i: number) => new Date(T0 + (i >= 40 && i < 160 ? 40 : i) * 60_000);
/** `_id`s that do NOT follow the insert order, so nothing passes just because Mongo returned rows in stored order. */
const mixedId = (i: number) => new Types.ObjectId(`${((i * 73) % N).toString(16).padStart(8, '0')}${'0'.repeat(16)}`);
const newestFirst = (rows: Array<{ _id: Types.ObjectId; createdAt: Date }>) =>
  [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (String(a._id) < String(b._id) ? 1 : -1)).map((r) => String(r._id));

const riderRow = (i: number) => ({ ...DONE_PROFILE, _id: mixedId(i), phone: `+9190000${10_000 + i}`, status: 'active', createdAt: createdAt(i) });
const pilotRow = (i: number) => ({ _id: mixedId(i), phone: `+9180000${10_000 + i}`, status: 'active', createdAt: createdAt(i) });
const pt = { type: 'Point', coordinates: [79.59, 17.97] };
const rideRow = (i: number, pilotId: Types.ObjectId, over: Record<string, unknown> = {}) => ({
  _id: mixedId(i), riderId: mixedId(0), pilotId, serviceType: 'bike', status: 'completed', quoteId: `q-${pilotId}-${i}`, distanceM: 1000, durationSec: 300,
  pickup: { address: 'Hanamkonda', location: pt }, drop: { address: 'Kazipet', location: pt },
  fareTotalPaise: 10000, paymentMethod: 'cash', createdAt: createdAt(i), ...over,
});
const rows = <T>(make: (i: number) => T) => Array.from({ length: N }, (_, i) => make(i));

async function adminGet() {
  const r = await app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' } });
  const headers = { authorization: `Bearer ${r.json().data.accessToken as string}` };
  return async (url: string) => {
    const res = await app.inject({ method: 'GET', url: `/api/v1${url}`, headers });
    expect(res.statusCode).toBe(200);
    return res.json().data;
  };
}

/** Every id the panel would show when an admin clicks through all the pages, in order. */
async function allPages(url: string, ids: (data: any) => string[]) {
  const get = await adminGet();
  const seen: string[] = [];
  for (let page = 1; page <= N / LIMIT; page += 1) seen.push(...ids(await get(`${url}?limit=${LIMIT}&page=${page}`)));
  expect(ids(await get(`${url}?limit=${LIMIT}&page=${N / LIMIT + 1}`))).toEqual([]);
  return seen;
}

/** What MongoDB really did for one admin request: the query profiler's entries for `collection`. */
async function profiled(collection: string, url: string) {
  const get = await adminGet();
  const db = Rider.db.db!;
  await db.command({ profile: 0 });
  await db.collection('system.profile').drop().catch(() => undefined);
  await db.command({ profile: 2 });
  try {
    await get(url);
  } finally {
    await db.command({ profile: 0 });
  }
  const entries = await db.collection('system.profile').find({ ns: `${db.databaseName}.${collection}` }).toArray();
  return {
    list: entries.find((e) => e.command.find && e.command.sort)!,
    count: entries.find((e) => e.command.aggregate && JSON.stringify(e.command.pipeline).includes('"$sum":1'))!,
  };
}

describe('admin lists: paging shows every record exactly once', () => {
  it('customers', async () => {
    const riders = rows(riderRow);
    await Rider.collection.insertMany(riders as never);
    const seen = await allPages('/admin/riders', (d) => d.items.map((r: { id: string }) => r.id));
    expect(new Set(seen).size).toBe(N);
    expect(seen).toEqual(newestFirst(riders));
  });

  it('pilots', async () => {
    const pilots = rows(pilotRow);
    await Pilot.collection.insertMany(pilots as never);
    const seen = await allPages('/admin/pilots', (d) => d.items.map((p: { id: string }) => p.id));
    expect(new Set(seen).size).toBe(N);
    expect(seen).toEqual(newestFirst(pilots));
  });

  it("one pilot's rides", async () => {
    const pilot = await Pilot.create({ phone: '+919000000201' });
    const other = await Pilot.create({ phone: '+919000000202' });
    const rides = rows((i) => rideRow(i, pilot._id));
    await Ride.collection.insertMany([...rides, rideRow(0, other._id, { _id: new Types.ObjectId() })] as never);
    const seen = await allPages(`/admin/pilots/${pilot._id}/rides`, (d) => d.rides.map((r: { _id: string }) => r._id));
    expect(new Set(seen).size).toBe(N);
    expect(seen).toEqual(newestFirst(rides));
  });
});

describe('admin lists: page 1 reads one page from an index, not the whole collection', () => {
  const expectIndexed = (list: Record<string, any>) => {
    expect(list.planSummary).toMatch(/^IXSCAN \{.*createdAt: -1/);
    expect(list.hasSortStage ?? false).toBe(false); // no in-memory sort
    expect(list.docsExamined).toBeLessThanOrEqual(LIMIT);
  };

  it('customers and pilots, both with the server-side time limit', async () => {
    await Rider.collection.insertMany(rows(riderRow) as never);
    await Pilot.collection.insertMany(rows(pilotRow) as never);
    for (const [collection, url] of [['riders', '/admin/riders'], ['pilots', '/admin/pilots']] as const) {
      const { list, count } = await profiled(collection, `${url}?limit=${LIMIT}`);
      expectIndexed(list);
      expect(list.command.maxTimeMS).toBe(HEAVY_QUERY_MAX_MS);
      expect(count.command.maxTimeMS).toBe(HEAVY_QUERY_MAX_MS);
    }
  });

  it("one pilot's rides, also when everyone else's rides are newer", async () => {
    const pilot = await Pilot.create({ phone: '+919000000203' });
    const other = await Pilot.create({ phone: '+919000000204' });
    await Ride.collection.insertMany([
      ...rows((i) => rideRow(i, pilot._id)),
      ...rows((i) => rideRow(i, other._id, { _id: new Types.ObjectId(), createdAt: new Date(T0 + (N + i) * 60_000) })),
    ] as never);
    expectIndexed((await profiled('rides', `/admin/pilots/${pilot._id}/rides?limit=${LIMIT}`)).list);
  });
});
