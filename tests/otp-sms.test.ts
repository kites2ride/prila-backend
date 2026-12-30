import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv, resetEnvCache } from '../src/config/env.js';
import { AppError } from '../src/lib/errors.js';
import { isIndianMobile, normalizeMsisdn, sendOtpSms } from '../src/modules/auth/sms.js';
import { requestOtp, resetOtpIpLimiter, verifyOtp } from '../src/modules/auth/service.js';
import { OtpChallenge, OtpPhoneLimit, OtpSmsDailyCounter } from '../src/modules/auth/model.js';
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
  // Pin the provider: a local .env with live MSG91 keys must not leak into these tests.
  SMS_PROVIDER: 'console',
  MSG91_AUTH_KEY: '',
  MSG91_TEMPLATE_ID: '',
};
function useEnv(extra: Record<string, string>) {
  resetEnvCache();
  loadEnv({ ...base, NODE_ENV: 'test', ...extra });
}
const MSG91 = { SMS_PROVIDER: 'msg91', MSG91_AUTH_KEY: 'k-secret-123', MSG91_TEMPLATE_ID: 'tpl-1' };
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

let fetchMock: ReturnType<typeof vi.fn>;
const okRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(async () => {
  fetchMock = vi.fn(async () => okRes({ type: 'success', message: 'id' }));
  vi.stubGlobal('fetch', fetchMock);
  resetOtpIpLimiter();
  await Promise.all([OtpChallenge.deleteMany({}), OtpSmsDailyCounter.deleteMany({})]);
  useEnv({});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('MSG91 sender', () => {
  it('posts the exact URL, headers and body', async () => {
    useEnv(MSG91);
    const r = await sendOtpSms('+919876543210', '4821', log);
    expect(r).toEqual({ sent: true, provider: 'msg91' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://control.msg91.com/api/v5/flow');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ accept: 'application/json', 'content-type': 'application/json', authkey: 'k-secret-123' });
    expect(JSON.parse(init.body as string)).toEqual({
      template_id: 'tpl-1',
      short_url: '0',
      realTimeResponse: '1',
      recipients: [{ mobiles: '919876543210', number: '4821' }],
    });
    expect(init.signal).toBeDefined();
  });

  it('normalizes phone formats', () => {
    for (const p of ['+919876543210', '9876543210', '919876543210', '+91 98765-43210']) {
      expect(normalizeMsisdn(p)).toBe('919876543210');
    }
    expect(normalizeMsisdn('12345')).toBeNull();
  });

  it('accepts only Indian mobiles starting 6-9', () => {
    for (const p of ['9876543210', '8123456789', '7012345678', '6000000000', '+916000000000']) {
      expect(isIndianMobile(p)).toBe(true);
    }
    for (const p of ['5876543210', '0123456789', '1234567890', '+915876543210', '+14155550123', '98765432101']) {
      expect(normalizeMsisdn(p)).toBeNull();
      expect(isIndianMobile(p)).toBe(false);
    }
  });

  it('throws SMS_SEND_FAILED on HTTP error, without leaking key/OTP', async () => {
    useEnv(MSG91);
    fetchMock.mockResolvedValueOnce(okRes({ type: 'error', message: 'bad' }, 401));
    const err = await sendOtpSms('9876543210', '4821', log).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err.code).toBe('SMS_SEND_FAILED');
    expect(err.statusCode).toBe(502);
    const logged = JSON.stringify((log as unknown as { error: ReturnType<typeof vi.fn> }).error.mock.calls);
    expect(logged).not.toContain('k-secret-123');
    expect(logged).not.toContain('4821');
    expect(logged).not.toContain('9876543210');
  });

  it('throws SMS_SEND_FAILED on HTTP 200 with type=error', async () => {
    useEnv(MSG91);
    fetchMock.mockResolvedValueOnce(okRes({ type: 'error', message: 'template' }));
    await expect(sendOtpSms('9876543210', '4821', log)).rejects.toMatchObject({ code: 'SMS_SEND_FAILED' });
  });

  it('throws SMS_SEND_FAILED (503) on network failure', async () => {
    useEnv(MSG91);
    fetchMock.mockRejectedValueOnce(new Error('boom'));
    await expect(sendOtpSms('9876543210', '4821', log)).rejects.toMatchObject({ code: 'SMS_SEND_FAILED', statusCode: 503 });
  });

  it('console provider makes no HTTP call', async () => {
    const r = await sendOtpSms('9876543210', '4821', log);
    expect(r.sent).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses to boot with msg91 and no key/template', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'test', SMS_PROVIDER: 'msg91' })).toThrow(/MSG91_AUTH_KEY/);
  });
});

describe('requestOtp wiring', () => {
  it('sends a 4-digit code via MSG91 for customer and pilot; no debug flag => code not returned', async () => {
    useEnv({ ...MSG91, ALLOW_OTP_DEBUG: 'false', DEMO_OTP_AUTOFILL: 'false' });
    await requestOtp(app, { phone: '9111111111', app: 'customer' });
    await requestOtp(app, { phone: '9111111112', app: 'pilot' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const sent = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string).recipients[0].number;
    expect(sent).toMatch(/^\d{4}$/);
    const res = await requestOtp(app, { phone: '9111111113', app: 'customer' });
    expect(res.debugCode).toBeUndefined(); // no debug flag set
  });

  it('SMS failure surfaces SMS_SEND_FAILED and does not burn the cooldown', async () => {
    useEnv({ ...MSG91, OTP_RESEND_COOLDOWN_SEC: '30' });
    await requestOtp(app, { phone: '9111111120', app: 'customer' });
    await OtpChallenge.updateOne({ phone: '+919111111120' }, { $unset: { lastSentAt: 1 } });
    fetchMock.mockResolvedValueOnce(okRes({ type: 'error' }));
    await expect(requestOtp(app, { phone: '9111111120', app: 'customer' })).rejects.toMatchObject({ code: 'SMS_SEND_FAILED' });
    await expect(requestOtp(app, { phone: '9111111120', app: 'customer' })).resolves.toBeTruthy();
  });

  it('enforces the per-phone resend cooldown', async () => {
    useEnv({ ...MSG91, OTP_RESEND_COOLDOWN_SEC: '30' });
    await requestOtp(app, { phone: '9111111130', app: 'customer' });
    const err = await requestOtp(app, { phone: '9111111130', app: 'customer' }).catch((e) => e);
    expect(err).toMatchObject({ code: 'OTP_COOLDOWN', statusCode: 429 });
    expect((err.details as { retryAfterSec: number }).retryAfterSec).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('caps OTPs per phone per hour (default 5)', async () => {
    useEnv(MSG91);
    for (let i = 0; i < 5; i++) await requestOtp(app, { phone: '9111111141', app: 'customer' });
    await expect(requestOtp(app, { phone: '9111111141', app: 'customer' })).rejects.toMatchObject({ code: 'OTP_REQUEST_LIMIT', statusCode: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('caps OTPs per phone per hour (OTP_MAX_REQUESTS_PER_HOUR)', async () => {
    useEnv({ ...MSG91, OTP_MAX_REQUESTS_PER_HOUR: '3' });
    for (let i = 0; i < 3; i++) await requestOtp(app, { phone: '9111111140', app: 'customer' });
    await expect(requestOtp(app, { phone: '9111111140', app: 'customer' })).rejects.toMatchObject({ code: 'OTP_REQUEST_LIMIT', statusCode: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('defaults: OTP_MAX_REQUESTS_PER_HOUR=5, OTP_MAX_SENDS_PER_DAY=10, OTP_MAX_FAILED_PER_DAY=10, OTP_GLOBAL_MAX_PER_DAY=500', () => {
    resetEnvCache();
    const e = loadEnv({ ...base, NODE_ENV: 'test' });
    expect(e.OTP_MAX_REQUESTS_PER_HOUR).toBe(5);
    expect(e.OTP_MAX_SENDS_PER_DAY).toBe(10);
    expect(e.OTP_MAX_FAILED_PER_DAY).toBe(10);
    expect(e.OTP_GLOBAL_MAX_PER_DAY).toBe(500);
    // Still env-configurable.
    resetEnvCache();
    const custom = loadEnv({
      ...base, NODE_ENV: 'test', OTP_MAX_REQUESTS_PER_HOUR: '7', OTP_MAX_SENDS_PER_DAY: '0', OTP_MAX_FAILED_PER_DAY: '0', OTP_GLOBAL_MAX_PER_DAY: '0',
    });
    expect(custom).toMatchObject({ OTP_MAX_REQUESTS_PER_HOUR: 7, OTP_MAX_SENDS_PER_DAY: 0, OTP_MAX_FAILED_PER_DAY: 0, OTP_GLOBAL_MAX_PER_DAY: 0 });
  });

  it('caps OTP requests per IP', async () => {
    useEnv({ ...MSG91, OTP_IP_MAX_PER_HOUR: '2' });
    await requestOtp(app, { phone: '9111111150', app: 'customer' }, { ip: '1.2.3.4' });
    await requestOtp(app, { phone: '9111111151', app: 'customer' }, { ip: '1.2.3.4' });
    await expect(requestOtp(app, { phone: '9111111152', app: 'customer' }, { ip: '1.2.3.4' })).rejects.toMatchObject({ code: 'OTP_RATE_LIMITED', statusCode: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('Indian mobile validation (SMS wallet guard)', () => {
  it('refuses a number not starting 6-9 with 400 INVALID_PHONE, before any DB write or SMS', async () => {
    useEnv(MSG91);
    for (const phone of ['5876543210', '0123456789', '1234567890', '+15876543210']) {
      const err = await requestOtp(app, { phone, app: 'customer' }).catch((e) => e);
      expect(err).toMatchObject({ code: 'INVALID_PHONE', statusCode: 400 });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await OtpChallenge.countDocuments({})).toBe(0);
    expect(await OtpPhoneLimit.countDocuments({})).toBe(0);
  });

  it('HTTP: POST /auth/otp/request with a 5xxxxxxxxx number is a clean 400 envelope', async () => {
    useEnv(MSG91);
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/request', payload: { phone: '5123456789', app: 'pilot' } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ ok: false, error: { code: 'INVALID_PHONE' } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts 9xxxxxxxxx / 6xxxxxxxxx / +91 spellings and sends the SMS', async () => {
    useEnv(MSG91);
    await requestOtp(app, { phone: '9123456701', app: 'customer' });
    await requestOtp(app, { phone: '6123456702', app: 'customer' });
    await requestOtp(app, { phone: '+917123456703', app: 'pilot' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('a DEMO_OTP_PHONES number is allowed even with a non-mobile prefix (no SMS)', async () => {
    useEnv({ ...MSG91, DEMO_OTP_PHONES: '5000000001', DEMO_OTP_CODE: '2468' });
    await expect(requestOtp(app, { phone: '5000000001', app: 'customer' })).resolves.toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    const v = await verifyOtp(app, { phone: '5000000001', app: 'customer', code: '2468' });
    expect(v.accessToken).toBeTruthy();
    // A different invalid number is still refused.
    await expect(requestOtp(app, { phone: '5000000002', app: 'customer' })).rejects.toMatchObject({ code: 'INVALID_PHONE' });
  });
});

describe('global daily SMS cap (OTP_GLOBAL_MAX_PER_DAY)', () => {
  it('returns 429 OTP_GLOBAL_LIMIT once the day budget is spent; no MSG91 call, no per-phone budget burnt', async () => {
    useEnv({ ...MSG91, OTP_GLOBAL_MAX_PER_DAY: '2' });
    await requestOtp(app, { phone: '9111111160', app: 'customer' });
    await requestOtp(app, { phone: '9111111161', app: 'pilot' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const err = await requestOtp(app, { phone: '9111111162', app: 'customer' }).catch((e) => e);
    expect(err).toMatchObject({ code: 'OTP_GLOBAL_LIMIT', statusCode: 429 });
    const retry = (err.details as { retryAfterSec: number }).retryAfterSec;
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(24 * 3600);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await OtpPhoneLimit.findOne({ phone: '+919111111162' }).lean())?.sendCount ?? 0).toBe(0);
    expect(await OtpChallenge.countDocuments({ phone: '+919111111162' })).toBe(0);
    // HTTP envelope.
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/request', payload: { phone: '9111111163', app: 'customer' } });
    expect(res.statusCode).toBe(429);
    expect(res.json()).toMatchObject({ ok: false, error: { code: 'OTP_GLOBAL_LIMIT' } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('demo numbers neither count toward nor get blocked by the global cap', async () => {
    useEnv({ ...MSG91, OTP_GLOBAL_MAX_PER_DAY: '1', DEMO_OTP_PHONES: '9333333399', DEMO_OTP_CODE: '1357' });
    await requestOtp(app, { phone: '9333333399', app: 'customer' });
    await requestOtp(app, { phone: '9111111170', app: 'customer' }); // uses the only unit
    await expect(requestOtp(app, { phone: '9111111171', app: 'customer' })).rejects.toMatchObject({ code: 'OTP_GLOBAL_LIMIT' });
    await expect(requestOtp(app, { phone: '9333333399', app: 'pilot' })).resolves.toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('the atomic claim holds under parallel sends and logs a sanitized warning', async () => {
    useEnv({ ...MSG91, OTP_GLOBAL_MAX_PER_DAY: '3' });
    await OtpSmsDailyCounter.createIndexes(); // the unique `day` index makes the first-claim race safe; build it now
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => sendOtpSms(`91111112${String(i).padStart(2, '0')}`, '4821', log).then(() => 'sent', (e) => e.code as string)),
    );
    expect(results.filter((r) => r === 'sent')).toHaveLength(3);
    expect(results.filter((r) => r === 'OTP_GLOBAL_LIMIT')).toHaveLength(5);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const counters = await OtpSmsDailyCounter.find({}).lean();
    expect(counters).toHaveLength(1);
    expect(counters[0]!.count).toBe(3);
    const warns = JSON.stringify((log as unknown as { warn: ReturnType<typeof vi.fn> }).warn.mock.calls);
    expect(warns).toContain('OTP global daily SMS cap reached');
    expect(warns).not.toContain('4821');
    expect(warns).not.toContain('9111111200');
  });

  it('a send MSG91 rejected is refunded (does not burn the global budget)', async () => {
    useEnv({ ...MSG91, OTP_GLOBAL_MAX_PER_DAY: '1' });
    fetchMock.mockResolvedValueOnce(okRes({ type: 'error' }));
    await expect(requestOtp(app, { phone: '9111111180', app: 'customer' })).rejects.toMatchObject({ code: 'SMS_SEND_FAILED' });
    await expect(requestOtp(app, { phone: '9111111181', app: 'customer' })).resolves.toBeTruthy();
    await expect(requestOtp(app, { phone: '9111111182', app: 'customer' })).rejects.toMatchObject({ code: 'OTP_GLOBAL_LIMIT' });
  });

  it('0 disables the cap; the console provider never counts', async () => {
    useEnv({ ...MSG91, OTP_GLOBAL_MAX_PER_DAY: '0' });
    for (let i = 0; i < 3; i++) await requestOtp(app, { phone: `911111119${i}`, app: 'customer' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    useEnv({ OTP_GLOBAL_MAX_PER_DAY: '1' }); // console provider
    for (let i = 0; i < 3; i++) await requestOtp(app, { phone: `911111129${i}`, app: 'customer' });
    expect(await OtpSmsDailyCounter.countDocuments({})).toBe(0);
  });
});

describe('demo flags', () => {
  it('production ignores DEMO_OTP_ANY_CODE, ALLOW_OTP_DEBUG and DEMO_OTP_AUTOFILL', async () => {
    resetEnvCache();
    // Bypass the prod admin-hash validation by loading as test, then flip NODE_ENV on the cached env object.
    const e = loadEnv({ ...base, NODE_ENV: 'test', ...MSG91, DEMO_OTP_ANY_CODE: 'true', ALLOW_OTP_DEBUG: 'true', DEMO_OTP_AUTOFILL: 'true' });
    (e as { NODE_ENV: string }).NODE_ENV = 'production';
    const res = await requestOtp(app, { phone: '9222222221', app: 'customer' });
    expect(res.debugCode).toBeUndefined();
    await expect(verifyOtp(app, { phone: '9222222221', app: 'customer', code: '0000' })).rejects.toMatchObject({ code: 'OTP_INVALID' });
  });

  it('non-production honours the debug flag', async () => {
    useEnv({ ...MSG91, ALLOW_OTP_DEBUG: 'true' });
    const res = await requestOtp(app, { phone: '9222222222', app: 'customer' });
    expect(res.debugCode).toMatch(/^\d{4}$/);
  });

  it('DEMO_OTP_PHONES skips MSG91 for those numbers only, and only their fixed code works', async () => {
    useEnv({ ...MSG91, DEMO_OTP_PHONES: '9333333333, +919444444444', DEMO_OTP_CODE: '1234' });
    await requestOtp(app, { phone: '9333333333', app: 'customer' });
    expect(fetchMock).not.toHaveBeenCalled();
    const v = await verifyOtp(app, { phone: '9333333333', app: 'customer', code: '1234' });
    expect(v.accessToken).toBeTruthy();
    // A real number still gets an SMS and cannot use the demo code.
    await requestOtp(app, { phone: '9555555555', app: 'customer' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const real = JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string).recipients[0].number;
    if (real !== '1234') {
      await expect(verifyOtp(app, { phone: '9555555555', app: 'customer', code: '1234' })).rejects.toMatchObject({ code: 'OTP_INVALID' });
    }
  });

  it('requires a 4-digit DEMO_OTP_CODE when phones are set', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'test', DEMO_OTP_PHONES: '9333333333', DEMO_OTP_CODE: 'abc' })).toThrow(/DEMO_OTP_CODE/);
  });
});
