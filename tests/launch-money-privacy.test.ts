import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { Types } from 'mongoose';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { deployProblems } from '../src/config/env.js';
import { LOG_REDACT, logSerializers, safeError, safeUrl, scrubText } from '../src/lib/logSafe.js';
import { hashPassword } from '../src/lib/password.js';
import { City, ConfigSingleton } from '../src/modules/app/model.js';
import { Pilot } from '../src/modules/auth/model.js';
import { hashPhone, PhoneHistory } from '../src/modules/auth/phoneHistory.js';
import { FraudFlag } from '../src/modules/fraud/model.js';
import { IncentiveRule, LedgerEntry, PilotWallet } from '../src/modules/ledger/model.js';
import { checkIncentives } from '../src/modules/ledger/service.js';
import { Ride, RideQuote } from '../src/modules/rides/model.js';
import { SafetyAlert } from '../src/modules/sos/model.js';
import { configCache } from '../src/lib/cache.js';
import { app, setupTestApp } from './helpers.js';
import { call, completeRide, DROP, newPilot, newRider, PICKUP, seedRideDoc, setFare } from './flow.js';

/** Launch-blocking money, sign-up, deploy and privacy fixes: each test replays the attack found in the audit. */
setupTestApp();

const adminToken = async () =>
  (await app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' } })).json().data
    .accessToken as string;

/* ───────────────────────── 7. daily bonus and fake coupon trips ───────────────────────── */

describe('daily trip bonus belongs to the day the trip was completed', () => {
  const bonuses = (pilotId: string) => LedgerEntry.countDocuments({ pilotId, type: 'incentive' });
  const DAY = 86_400_000;
  const istNoon = (daysAgo: number) =>
    new Date(new Date(`${new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })}T12:00:00+05:30`).getTime() - daysAgo * DAY);

  async function trips(pilotId: string, n: number, completedAt: Date) {
    const ids: Types.ObjectId[] = [];
    for (let i = 0; i < n; i++) ids.push((await seedRideDoc({ riderId: new Types.ObjectId(), pilotId, status: 'paid', completedAt }))._id as Types.ObjectId);
    await Ride.collection.updateMany({ _id: { $in: ids } }, { $set: { createdAt: completedAt, updatedAt: completedAt } });
    return ids.map(String);
  }
  const rule = (threshold: number) => IncentiveRule.create({ code: `DAY${threshold}`, title: 'x', enabled: true, amountPaise: 5000, trigger: 'trips_per_day', threshold });

  it("rating yesterday's trips today does not pay yesterday's bonus again", async () => {
    const pilot = await newPilot();
    const cityId = String((await City.findOne())!._id);
    await rule(10);
    const old = await trips(pilot.id, 10, istNoon(1));
    await checkIncentives(pilot.id, cityId, istNoon(1));
    expect(await bonuses(pilot.id)).toBe(1); // earned yesterday
    await trips(pilot.id, 1, new Date());
    for (const id of old) expect((await call(pilot.token, 'POST', `/pilot/rides/${id}/rate`, { rating: 5, tags: [] })).statusCode).toBe(200);
    await checkIncentives(pilot.id, cityId);
    expect(await bonuses(pilot.id)).toBe(1); // one trip today is not ten
  });

  it('a trip finished at 23:59 IST and settled after midnight still counts for its own day, once', async () => {
    const pilot = await newPilot();
    const cityId = String((await City.findOne())!._id);
    await rule(2);
    const late = new Date(istNoon(1).getTime() + 11.99 * 3_600_000);
    await trips(pilot.id, 1, istNoon(1));
    await trips(pilot.id, 1, late);
    await checkIncentives(pilot.id, cityId, late);
    await checkIncentives(pilot.id, cityId, late);
    expect(await bonuses(pilot.id)).toBe(1);
    await checkIncentives(pilot.id, cityId); // today: no trips at all
    expect(await bonuses(pilot.id)).toBe(1);
  });
});

describe('a fake trip earns no coupon money', () => {
  async function couponTrip(o: { seconds: number; movedM: number; quotedM?: number; path?: Array<[number, number, number]> }) {
    const doc = await ConfigSingleton.findOne({ key: 'dispatch' });
    await ConfigSingleton.updateOne({ key: 'dispatch' }, { $set: { value: { ...(doc!.value as object), minTripDurationSec: 60, minTripMovementM: 100 } } });
    configCache.clear();
    await setFare();
    const rider = await newRider();
    const pilot = await newPilot();
    const startedAt = new Date(Date.now() - o.seconds * 1000);
    const steps = 20;
    const crumbs = Array.from({ length: steps + 1 }, (_, i) => [
      PICKUP.lng, PICKUP.lat + (o.movedM / 111_195) * (i / steps), +startedAt + (o.seconds * 1000 * i) / steps - (i === steps ? 1000 : 0),
    ]);
    const ride = await seedRideDoc({
      riderId: rider.id, pilotId: pilot.id, status: 'in_progress', distanceM: o.quotedM ?? 10_000, durationSec: 1500, startedAt, paymentStatus: 'unpaid',
      fareTotalPaise: 5500, discountPaise: 5000, originalFarePaise: 10_500, fare: { totalPaise: 5500, platformFeePaise: 500, discountPaise: 5000 },
      breadcrumbs: crumbs,
    });
    const done = await completeRide(pilot, String(ride._id), { collectedCash: true });
    expect(done.statusCode, done.body).toBe(200); // the rider is never stuck in a ride
    return {
      ride: (await Ride.findById(ride._id))!,
      subsidies: await LedgerEntry.countDocuments({ rideId: ride._id, type: 'coupon_subsidy' }),
      flags: await FraudFlag.countDocuments({ type: 'SUSPICIOUS_TRIP', rideId: ride._id }),
      balance: (await PilotWallet.findOne({ pilotId: pilot.id }).lean())?.balancePaise ?? 0,
    };
  }

  it('61 seconds and 120 m on a 10 km coupon ride (the audit attack)', async () => {
    const t = await couponTrip({ seconds: 61, movedM: 120 });
    expect(t.ride.status).toBe('paid');
    expect(t.ride.suspiciousTrip).toBe(true);
    expect(t.ride.suspiciousReasons).toContain('shorter_than_quoted');
    expect(t).toMatchObject({ subsidies: 0, flags: 1, balance: 0 });
  });

  it('"driving" 10 km in 70 seconds', async () => {
    const t = await couponTrip({ seconds: 70, movedM: 10_000 });
    expect(t.ride.suspiciousReasons).toContain('faster_than_possible');
    expect(t.subsidies).toBe(0);
  });

  it('a real 10 km trip keeps its coupon money, also when it was a bit shorter than quoted', async () => {
    for (const movedM of [10_000, 6000]) {
      const t = await couponTrip({ seconds: 1500, movedM });
      expect(t.ride.suspiciousTrip, String(movedM)).toBeFalsy();
      expect(t).toMatchObject({ subsidies: 1, flags: 0 });
    }
  });
});

/* ───────────────────────── 8. deploy check ───────────────────────── */

describe('deploy check', () => {
  const production = async (): Promise<Record<string, string>> => ({
    NODE_ENV: 'production', MONGODB_URI: 'mongodb://127.0.0.1/x', JWT_SECRET: 'prod-jwt-secret-0123456789-abcdefghijklmnop',
    SHARE_TOKEN_SECRET: 'prod-share-secret-0123456789-abcdefghijklm', QUOTE_TOKEN_SECRET: 'prod-quote-secret-0123456789-abcdefghijklm',
    PHONE_HISTORY_PEPPER: 'prod-phone-pepper-0123456789-abcdefghijklm', PAYOUT_ENC_KEY: Buffer.alloc(32, 1).toString('base64'),
    ADMIN_LOGINS: JSON.stringify({ 'a@b.c': await hashPassword('a-long-admin-pass') }), SMS_PROVIDER: 'console',
  });

  it('only exactly NODE_ENV=production passes', async () => {
    const good = await production();
    expect(deployProblems(good)).toEqual([]);
    for (const NODE_ENV of ['development', 'test', 'staging', 'Production', '']) {
      expect(deployProblems({ ...good, NODE_ENV })[0], NODE_ENV).toContain('NODE_ENV: must be exactly "production"');
    }
    const { NODE_ENV: _gone, ...unset } = good;
    expect(deployProblems(unset)[0]).toContain('not set');
  });

  it('a development server with an OTP bypass on lists both problems', async () => {
    for (const flag of ['ALLOW_OTP_DEBUG', 'DEMO_OTP_ANY_CODE']) {
      const problems = deployProblems({ ...(await production()), NODE_ENV: 'development', [flag]: 'true' });
      expect(problems.some((p) => p.startsWith('NODE_ENV:'))).toBe(true);
      expect(problems.some((p) => p.startsWith(`${flag}:`))).toBe(true);
    }
  });

  it('the script Jenkins runs exits 1 and says so, and prints no secret', async () => {
    const good = await production();
    const root = process.cwd();
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'prila-check-')); // no .env here: only what is passed in counts
    const run = (extra: Record<string, string>) => {
      const res = spawnSync(process.execPath, [path.join(root, 'node_modules/tsx/dist/cli.mjs'), path.join(root, 'src/scripts/check-env.ts')], {
        cwd, encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir(), ...good, ...extra } as NodeJS.ProcessEnv,
      });
      return { code: res.status, out: `${res.stdout}${res.stderr}` };
    };
    const ok = run({});
    expect(ok.out).toContain('Environment OK');
    expect(ok.code).toBe(0);
    for (const [name, value] of [['NODE_ENV', 'development'], ['NODE_ENV', ''], ['ALLOW_OTP_DEBUG', 'true']] as const) {
      const bad = run({ [name]: value });
      expect(bad.code, bad.out).toBe(1);
      expect(bad.out).toContain('DEPLOY BLOCKED');
      expect(bad.out).toContain(name);
      expect(bad.out).not.toContain(good.JWT_SECRET);
    }
  }, 60_000);
});

/* ───────────────────────── 9. database bloat ───────────────────────── */

describe('place texts and quotes cannot fill the database', () => {
  it('a name or address over 250 characters is a 400, on pickup and drop; 250 is fine', async () => {
    await setFare();
    const rider = await newRider();
    const estimate = (pickup: object, drop: object) =>
      call(rider.token, 'POST', '/rides/estimate', { serviceType: 'bike', pickup: { ...PICKUP, ...pickup }, drop: { ...DROP, ...drop } });
    const long = 'x'.repeat(251);
    for (const [p, d] of [[{ name: long }, {}], [{ address: long }, {}], [{}, { name: long }], [{}, { address: long }]] as const) {
      expect((await estimate(p, d)).statusCode).toBe(400);
    }
    expect(await RideQuote.countDocuments({ riderId: rider.id })).toBe(0);
    const max = { name: 'n'.repeat(250), address: 'అ'.repeat(250) };
    const ok = await estimate(max, max);
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it('MongoDB deletes fare quotes 24 hours after they were made', async () => {
    await RideQuote.syncIndexes();
    const ttl = (await RideQuote.collection.indexes()).find((i) => i.expireAfterSeconds !== undefined);
    expect(ttl).toMatchObject({ key: { createdAt: 1 }, expireAfterSeconds: 86_400 });
  });
});

/* ───────────────────────── 10. banned pilots ───────────────────────── */

describe('a banned pilot cannot come back with a clean account on the same number', () => {
  let n = 0;
  async function login(phone: string) {
    const otp = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/request', payload: { phone, app: 'pilot' }, remoteAddress: `10.9.0.${++n}` });
    return app.inject({ method: 'POST', url: '/api/v1/auth/otp/verify', payload: { phone, app: 'pilot', code: otp.json().data.debugCode }, remoteAddress: `10.9.0.${n}` });
  }
  const signedUp = async (phone: string) => {
    const res = await login(phone);
    expect(res.statusCode, res.body).toBe(200);
    const pilot = (await Pilot.findOne({ phone: `+91${phone}` }))!;
    return { id: String(pilot._id), token: res.json().data.accessToken as string };
  };
  const remove = (token: string) => app.inject({ method: 'DELETE', url: '/api/v1/pilot/account', headers: { authorization: `Bearer ${token}` } });
  const refused = async (phone: string) => {
    const res = await login(phone);
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json().error.code).toBe('ACCOUNT_SUSPENDED');
    expect(res.body).not.toContain('accessToken');
    expect(await Pilot.countDocuments({ phone: `+91${phone}` })).toBe(0); // no new account either
  };
  const suspend = async (id: string, on = true) =>
    expect((await call(await adminToken(), 'POST', `/admin/pilots/${id}/${on ? 'suspend' : 'unsuspend'}`, on ? { reason: 'fraud on rides' } : undefined)).statusCode).toBe(200);

  it('suspended after deleting the account: the number stays banned until ops unsuspend', async () => {
    const phone = '9666600001';
    const p = await signedUp(phone);
    expect((await remove(p.token)).statusCode).toBe(204);
    await suspend(p.id);
    await refused(phone);
    // Only the hash is stored.
    const row = (await PhoneHistory.findOne({ app: 'pilot', phoneHash: hashPhone(`+91${phone}`) }).lean())!;
    expect(JSON.stringify(row)).not.toContain(phone);
  });

  it('deleting while a safety report is open does not wash it off', async () => {
    const phone = '9666600002';
    const p = await signedUp(phone);
    await SafetyAlert.create({ type: 'SHAKTHI_PILOT_MISMATCH', severity: 'high', status: 'open', pilotId: p.id, riderId: new Types.ObjectId() });
    expect((await remove(p.token)).statusCode).toBe(204);
    await refused(phone);
  });

  it('suspended first, account row gone later: still refused; unsuspend opens the number again', async () => {
    const phone = '9666600003';
    const p = await signedUp(phone);
    await suspend(p.id);
    await Pilot.updateOne({ _id: p.id }, { $set: { phone: `deleted:${p.id}` } });
    await refused(phone);
    await suspend(p.id, false);
    expect((await login(phone)).statusCode).toBe(200);
  });

  it('a pilot in good standing can delete and sign up again; a pilot ban never blocks the customer app', async () => {
    const phone = '9666600004';
    const p = await signedUp(phone);
    expect((await remove(p.token)).statusCode).toBe(204);
    const again = await signedUp(phone);
    expect(again.id).not.toBe(p.id);
    await suspend(again.id);
    const otp = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/request', payload: { phone, app: 'customer' } });
    const rider = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/verify', payload: { phone, app: 'customer', code: otp.json().data.debugCode } });
    expect(rider.statusCode, rider.body).toBe(200);
  });
});

/* ───────────────────────── 11. logs ───────────────────────── */

describe('server logs hold no phone number and no exact location', () => {
  it('scrubs phones and precise coordinates from any text, and leaves normal text alone', () => {
    for (const t of ['+919876543210', '919876543210', '9876543210', '09876543210', '98765 43210', '+91 98765-43210', 'dup key: { phone: "+919876543210" }']) {
      expect(scrubText(`x ${t} y`), t).not.toMatch(/98765|43210/);
    }
    expect(scrubText('at 17.968945,79.594123')).toBe('at [coord],[coord]');
    for (const keep of ['ride 64b0000000000000000000aa', 'took 12.345 ms', 'at 1767090000000', 'v5.10.2', 'line 1234567890 of file']) expect(scrubText(keep)).toBe(keep);
  });

  it('request lines keep the path and parameter names only', () => {
    expect(safeUrl('/api/v1/pilots/nearby?lat=17.968945&lng=79.594123&serviceType=bike')).toBe('/api/v1/pilots/nearby?lat=…&lng=…&serviceType=…');
    expect(safeUrl('/api/v1/admin/pilots?search=9876543210')).toBe('/api/v1/admin/pilots?search=…');
    expect(safeUrl('/api/v1/share/rides/secret-token-123')).not.toContain('secret-token-123');
  });

  it('through the real logger settings: request, database error and phone field', () => {
    let out = '';
    const log = pino({ redact: LOG_REDACT, serializers: logSerializers }, new Writable({ write: (c, _e, cb) => ((out += String(c)), cb()) }));
    const err = Object.assign(new Error('E11000 duplicate key { phone: "+919876543210" } near 17.968945'), { code: 11000, keyValue: { phone: '+919876543210' } });
    log.error({ err }, 'request failed');
    log.info({ req: { method: 'GET', url: '/api/v1/maps/reverse?lat=17.968945&lng=79.594123', host: 'h', ip: '1.2.3.4' } });
    log.info({ phone: '+919876543210' });
    expect(out).toContain('E11000');
    expect(out).toContain('11000');
    for (const leak of ['9876543210', '17.968945', '79.594123']) expect(out).not.toContain(leak);
    expect(safeError('call 9876543210').message).toBe('call [phone]');
  });
});
