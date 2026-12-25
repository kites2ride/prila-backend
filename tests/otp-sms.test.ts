import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv, resetEnvCache } from '../src/config/env.js';
import { AppError } from '../src/lib/errors.js';
import { normalizeMsisdn, sendOtpSms } from '../src/modules/auth/sms.js';
import { requestOtp, resetOtpIpLimiter, verifyOtp } from '../src/modules/auth/service.js';
import { OtpChallenge } from '../src/modules/auth/model.js';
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
  await OtpChallenge.deleteMany({});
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

  it('caps OTPs per phone per hour (default 10)', async () => {
    useEnv(MSG91);
    for (let i = 0; i < 10; i++) await requestOtp(app, { phone: '9111111141', app: 'customer' });
    await expect(requestOtp(app, { phone: '9111111141', app: 'customer' })).rejects.toMatchObject({ code: 'OTP_REQUEST_LIMIT', statusCode: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(10);
  });

  it('caps OTPs per phone per hour (OTP_MAX_REQUESTS_PER_HOUR)', async () => {
    useEnv({ ...MSG91, OTP_MAX_REQUESTS_PER_HOUR: '5' });
    for (let i = 0; i < 5; i++) await requestOtp(app, { phone: '9111111140', app: 'customer' });
    await expect(requestOtp(app, { phone: '9111111140', app: 'customer' })).rejects.toMatchObject({ code: 'OTP_REQUEST_LIMIT', statusCode: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('caps OTP requests per IP', async () => {
    useEnv({ ...MSG91, OTP_IP_MAX_PER_HOUR: '2' });
    await requestOtp(app, { phone: '9111111150', app: 'customer' }, { ip: '1.2.3.4' });
    await requestOtp(app, { phone: '9111111151', app: 'customer' }, { ip: '1.2.3.4' });
    await expect(requestOtp(app, { phone: '9111111152', app: 'customer' }, { ip: '1.2.3.4' })).rejects.toMatchObject({ code: 'OTP_RATE_LIMITED', statusCode: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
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
