import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv, resetEnvCache } from '../src/config/env.js';
import { _otpIpLimiterForTests, requestOtp, resetOtpIpLimiter, verifyOtp } from '../src/modules/auth/service.js';
import { OtpChallenge, OtpPhoneLimit } from '../src/modules/auth/model.js';
import { app, setupTestApp } from './helpers.js';

setupTestApp();

const base = {
  MONGODB_URI: 'mongodb://127.0.0.1/unused',
  JWT_SECRET: 'test-jwt-secret-key-32chars!!',
  ADMIN_LOGINS: JSON.stringify({ 'ops@prila.local': 'adminpass' }),
  PAYOUT_ENC_KEY: Buffer.alloc(32, 7).toString('base64'),
  LOG_LEVEL: 'silent',
  R2_ACCOUNT_ID: '',
  R2_BUCKET: '',
  OTP_RESEND_COOLDOWN_SEC: '0',
  OTP_IP_MAX_PER_HOUR: '100000',
  SMS_PROVIDER: 'msg91',
  MSG91_AUTH_KEY: 'k-test',
  MSG91_TEMPLATE_ID: 'tpl-1',
  ALLOW_OTP_DEBUG: 'true',
};
function useEnv(extra: Record<string, string> = {}) {
  resetEnvCache();
  loadEnv({ ...base, NODE_ENV: 'test', ...extra });
}

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ type: 'success', message: 'id' }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  resetOtpIpLimiter();
  await Promise.all([OtpChallenge.deleteMany({}), OtpPhoneLimit.deleteMany({})]);
});
afterEach(() => {
  vi.unstubAllGlobals();
  _otpIpLimiterForTests(50_000);
});

/** A guaranteed-wrong 4-digit code for the current challenge. */
const wrong = (code: string) => (code === '1000' ? '1001' : '1000');

describe('OTP rolling 24h caps', () => {
  it('caps codes sent per phone per 24h across hourly windows, with retryAfterSec', async () => {
    useEnv({ OTP_MAX_SENDS_PER_DAY: '3' });
    const phone = '9333333301';
    for (let i = 0; i < 3; i++) {
      await requestOtp(app, { phone, app: i % 2 ? 'pilot' : 'customer' });
      // Pretend the hourly window rolled over: the hourly cap must not be what stops us.
      await OtpChallenge.updateMany({ phone: `+91${phone}` }, { $set: { windowStartedAt: new Date(Date.now() - 2 * 3_600_000) } });
    }
    const err = await requestOtp(app, { phone, app: 'customer' }).catch((e) => e);
    expect(err).toMatchObject({ code: 'OTP_REQUEST_LIMIT', statusCode: 429 });
    const retry = (err.details as { retryAfterSec: number }).retryAfterSec;
    expect(retry).toBeGreaterThan(23 * 3600);
    expect(retry).toBeLessThanOrEqual(24 * 3600);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // Another phone is unaffected.
    await expect(requestOtp(app, { phone: '9333333302', app: 'customer' })).resolves.toBeTruthy();
  });

  it('the send window rolls after 24h', async () => {
    useEnv({ OTP_MAX_SENDS_PER_DAY: '1' });
    const phone = '9333333303';
    await requestOtp(app, { phone, app: 'customer' });
    await expect(requestOtp(app, { phone, app: 'customer' })).rejects.toMatchObject({ code: 'OTP_REQUEST_LIMIT' });
    await OtpPhoneLimit.updateOne({ phone: `+91${phone}` }, { $set: { sendWindowStart: new Date(Date.now() - 24 * 3_600_000 - 1000) } });
    await expect(requestOtp(app, { phone, app: 'customer' })).resolves.toBeTruthy();
  });

  it('a failed SMS send is refunded (does not burn the daily budget)', async () => {
    useEnv({ OTP_MAX_SENDS_PER_DAY: '1' });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ type: 'error' }), { status: 500 }));
    await expect(requestOtp(app, { phone: '9333333304', app: 'customer' })).rejects.toMatchObject({ code: 'SMS_SEND_FAILED' });
    await expect(requestOtp(app, { phone: '9333333304', app: 'customer' })).resolves.toBeTruthy();
  });

  it('caps wrong guesses per phone per 24h and a resend does NOT reset it', async () => {
    useEnv({ OTP_MAX_FAILED_PER_DAY: '7' });
    const phone = '9333333310';
    let guesses = 0;
    // Round 1: 5 wrong guesses exhaust the per-challenge budget.
    let { debugCode } = await requestOtp(app, { phone, app: 'customer' });
    for (let i = 0; i < 5; i++, guesses++) {
      await expect(verifyOtp(app, { phone, app: 'customer', code: wrong(debugCode!) })).rejects.toMatchObject({ code: 'OTP_INVALID' });
    }
    // Resend: the per-challenge budget resets, the daily one does not.
    ({ debugCode } = await requestOtp(app, { phone, app: 'customer' }));
    for (; guesses < 7; guesses++) {
      await expect(verifyOtp(app, { phone, app: 'customer', code: wrong(debugCode!) })).rejects.toMatchObject({ code: 'OTP_INVALID' });
    }
    // 8th guess, even the CORRECT code, is refused.
    const err = await verifyOtp(app, { phone, app: 'customer', code: debugCode! }).catch((e) => e);
    expect(err).toMatchObject({ code: 'OTP_LOCKED', statusCode: 429 });
    expect((err.details as { retryAfterSec: number }).retryAfterSec).toBeGreaterThan(0);
    // Requesting a new code is refused too (no SMS wasted), with retryAfterSec.
    const sendsBefore = fetchMock.mock.calls.length;
    const reqErr = await requestOtp(app, { phone, app: 'pilot' }).catch((e) => e);
    expect(reqErr).toMatchObject({ code: 'OTP_LOCKED', statusCode: 429 });
    expect((reqErr.details as { retryAfterSec: number }).retryAfterSec).toBeGreaterThan(23 * 3600);
    expect(fetchMock.mock.calls.length).toBe(sendsBefore);
  });

  it('a successful login resets the failed-guess counter', async () => {
    useEnv({ OTP_MAX_FAILED_PER_DAY: '3' });
    const phone = '9333333320';
    let { debugCode } = await requestOtp(app, { phone, app: 'customer' });
    await expect(verifyOtp(app, { phone, app: 'customer', code: wrong(debugCode!) })).rejects.toMatchObject({ code: 'OTP_INVALID' });
    await expect(verifyOtp(app, { phone, app: 'customer', code: wrong(debugCode!) })).rejects.toMatchObject({ code: 'OTP_INVALID' });
    await expect(verifyOtp(app, { phone, app: 'customer', code: debugCode! })).resolves.toMatchObject({ accessToken: expect.any(String) });
    expect((await OtpPhoneLimit.findOne({ phone: `+91${phone}` }).lean())?.failCount).toBe(0);
    ({ debugCode } = await requestOtp(app, { phone, app: 'customer' }));
    await expect(verifyOtp(app, { phone, app: 'customer', code: wrong(debugCode!) })).rejects.toMatchObject({ code: 'OTP_INVALID' });
    await expect(verifyOtp(app, { phone, app: 'customer', code: wrong(debugCode!) })).rejects.toMatchObject({ code: 'OTP_INVALID' });
    await expect(verifyOtp(app, { phone, app: 'customer', code: debugCode! })).resolves.toBeTruthy();
  });

  it('parallel wrong guesses cannot overshoot the daily cap', async () => {
    useEnv({ OTP_MAX_FAILED_PER_DAY: '3' });
    const phone = '9333333330';
    const { debugCode } = await requestOtp(app, { phone, app: 'customer' });
    const results = await Promise.all(
      Array.from({ length: 5 }, () => verifyOtp(app, { phone, app: 'customer', code: wrong(debugCode!) }).catch((e) => e.code as string)),
    );
    expect(results.filter((c) => c === 'OTP_INVALID')).toHaveLength(3);
    expect(results.filter((c) => c === 'OTP_LOCKED')).toHaveLength(2);
    expect((await OtpPhoneLimit.findOne({ phone: `+91${phone}` }).lean())?.failCount).toBe(3);
  });
});

describe('OTP defaults: 24h wrong-guess lockout (OTP_MAX_FAILED_PER_DAY = 10)', () => {
  it('with default env, 10 wrong codes across a resend lock the phone: the correct code and new requests are refused', async () => {
    useEnv();
    const phone = '9333333390';
    let debugCode: string | undefined;
    for (let round = 0; round < 2; round++) {
      ({ debugCode } = await requestOtp(app, { phone, app: 'customer' }));
      for (let i = 0; i < 5; i++) {
        await expect(verifyOtp(app, { phone, app: 'customer', code: wrong(debugCode!) })).rejects.toMatchObject({ code: 'OTP_INVALID' });
      }
    }
    expect((await OtpPhoneLimit.findOne({ phone: `+91${phone}` }).lean())?.failCount).toBe(10);
    // Requesting a new code is refused while locked: no SMS is wasted.
    await expect(requestOtp(app, { phone, app: 'customer' })).rejects.toMatchObject({ code: 'OTP_LOCKED', statusCode: 429 });
    // Even with per-code attempts left on the live challenge, the daily budget is spent: the CORRECT code is refused.
    await OtpChallenge.updateOne({ phone: `+91${phone}`, app: 'customer' }, { $set: { attempts: 0 } });
    const err = await verifyOtp(app, { phone, app: 'customer', code: debugCode! }).catch((e) => e);
    expect(err).toMatchObject({ code: 'OTP_LOCKED', statusCode: 429 });
    expect((err.details as { retryAfterSec: number }).retryAfterSec).toBeGreaterThan(23 * 3600);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The other app is locked too (the budget is per phone).
    await expect(requestOtp(app, { phone, app: 'pilot' })).rejects.toMatchObject({ code: 'OTP_LOCKED' });
    // After 24h the window frees up and the right code logs in again.
    await OtpPhoneLimit.updateOne({ phone: `+91${phone}` }, { $set: { failWindowStart: new Date(Date.now() - 24 * 3_600_000 - 1000) } });
    ({ debugCode } = await requestOtp(app, { phone, app: 'pilot' }));
    await expect(verifyOtp(app, { phone, app: 'pilot', code: debugCode! })).resolves.toMatchObject({ accessToken: expect.any(String) });
  });

  it('parallel wrong verifies never exceed 5 per code nor 10 per day (default env)', async () => {
    useEnv();
    const phone = '9333333392';
    const burst = async (code: string) =>
      Promise.all(Array.from({ length: 12 }, () => verifyOtp(app, { phone, app: 'customer', code: wrong(code) }).catch((e) => e.code as string)));
    let { debugCode } = await requestOtp(app, { phone, app: 'customer' });
    let results = await burst(debugCode!);
    expect(results.filter((c) => c === 'OTP_INVALID')).toHaveLength(5); // per-code cap
    expect(results.filter((c) => c === 'OTP_LOCKED')).toHaveLength(7);
    expect((await OtpPhoneLimit.findOne({ phone: `+91${phone}` }).lean())?.failCount).toBe(5);

    ({ debugCode } = await requestOtp(app, { phone, app: 'customer' }));
    results = await burst(debugCode!);
    expect(results.filter((c) => c === 'OTP_INVALID')).toHaveLength(5);
    expect(results.filter((c) => c === 'OTP_LOCKED')).toHaveLength(7);
    expect((await OtpPhoneLimit.findOne({ phone: `+91${phone}` }).lean())?.failCount).toBe(10); // daily cap

    await expect(requestOtp(app, { phone, app: 'customer' })).rejects.toMatchObject({ code: 'OTP_LOCKED', statusCode: 429 });
  });

  it('a correct code raced against wrong guesses at the cap cannot slip past it', async () => {
    useEnv();
    const phone = '9333333393';
    const { debugCode } = await requestOtp(app, { phone, app: 'customer' });
    // One unit left in the 24h budget.
    await OtpPhoneLimit.updateOne({ phone: `+91${phone}` }, { $set: { failCount: 9, failWindowStart: new Date() } });
    const results = await Promise.all([
      verifyOtp(app, { phone, app: 'customer', code: wrong(debugCode!) }).then(() => 'OK', (e) => e.code as string),
      verifyOtp(app, { phone, app: 'customer', code: wrong(debugCode!) }).then(() => 'OK', (e) => e.code as string),
      verifyOtp(app, { phone, app: 'customer', code: debugCode! }).then(() => 'OK', (e) => e.code as string),
      verifyOtp(app, { phone, app: 'customer', code: wrong(debugCode!) }).then(() => 'OK', (e) => e.code as string),
    ]);
    expect(results.filter((c) => c === 'OK').length).toBeLessThanOrEqual(1);
    if (!results.includes('OK')) {
      // A wrong guess took the last unit: everything else, including the RIGHT code, was locked out.
      expect(results.filter((c) => c === 'OTP_INVALID')).toHaveLength(1);
      expect(results.filter((c) => c === 'OTP_LOCKED')).toHaveLength(3);
      expect((await OtpPhoneLimit.findOne({ phone: `+91${phone}` }).lean())?.failCount).toBe(10);
      const late = await verifyOtp(app, { phone, app: 'customer', code: debugCode! }).catch((e) => e);
      expect(late).toMatchObject({ code: 'OTP_LOCKED', statusCode: 429 });
    } else {
      // The right code took the last unit and logged in exactly once (a legitimate login resets the budget, so a wrong
      // guess that claims only after that reset is not a bypass).
      expect(results.filter((c) => c === 'OK')).toHaveLength(1);
    }
  });

  it('demo (Play-review) numbers are exempt from the wrong-code cap even when it is on', async () => {
    useEnv({ OTP_MAX_FAILED_PER_DAY: '2', DEMO_OTP_PHONES: '9333333391', DEMO_OTP_CODE: '4321' });
    const phone = '9333333391';
    for (let round = 0; round < 2; round++) {
      await requestOtp(app, { phone, app: 'customer' });
      for (let i = 0; i < 3; i++) {
        await expect(verifyOtp(app, { phone, app: 'customer', code: '1111' })).rejects.toMatchObject({ code: 'OTP_INVALID' });
      }
    }
    await requestOtp(app, { phone, app: 'customer' });
    await expect(verifyOtp(app, { phone, app: 'customer', code: '4321' })).resolves.toMatchObject({ accessToken: expect.any(String) });
  });
});

describe('OTP per-IP map eviction', () => {
  it('evicts the oldest IPs at the cap instead of clearing everyone', async () => {
    useEnv({ OTP_IP_MAX_PER_HOUR: '1' });
    const map = _otpIpLimiterForTests(3);
    await requestOtp(app, { phone: '9444444401', app: 'customer' }, { ip: '10.0.0.1' });
    // 10.0.0.1 is now at its limit.
    await expect(requestOtp(app, { phone: '9444444402', app: 'customer' }, { ip: '10.0.0.1' })).rejects.toMatchObject({ code: 'OTP_RATE_LIMITED' });
    await requestOtp(app, { phone: '9444444403', app: 'customer' }, { ip: '10.0.0.2' });
    await requestOtp(app, { phone: '9444444404', app: 'customer' }, { ip: '10.0.0.3' });
    expect(map.size).toBe(3);
    // A 4th IP evicts only the oldest (10.0.0.1); 10.0.0.2 and .3 keep their counters.
    await requestOtp(app, { phone: '9444444405', app: 'customer' }, { ip: '10.0.0.4' });
    expect(map.size).toBe(3);
    expect(map.has('10.0.0.1')).toBe(false);
    expect([...map.keys()]).toEqual(['10.0.0.2', '10.0.0.3', '10.0.0.4']);
    await expect(requestOtp(app, { phone: '9444444406', app: 'customer' }, { ip: '10.0.0.2' })).rejects.toMatchObject({ code: 'OTP_RATE_LIMITED' });
  });
});
