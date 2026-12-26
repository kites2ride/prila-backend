import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadEnv, PROD_FORBIDDEN_OTP_FLAGS, resetEnvCache, validateEnvSafe } from '../src/config/env.js';
import { hashPassword } from '../src/lib/password.js';

// Every flag pinned off so a developer's local .env can never decide these results; SMS pinned to console.
const FLAGS_OFF = Object.fromEntries(PROD_FORBIDDEN_OTP_FLAGS.map((k) => [k, 'false']));

async function prodBase(): Promise<Record<string, string>> {
  return {
    NODE_ENV: 'production',
    MONGODB_URI: 'mongodb://127.0.0.1/x',
    JWT_SECRET: 'prod-jwt-secret-0123456789-abcdefghijklmnop',
    SHARE_TOKEN_SECRET: 'prod-share-secret-0123456789-abcdefghijklm',
    QUOTE_TOKEN_SECRET: 'prod-quote-secret-0123456789-abcdefghijklm',
    PHONE_HISTORY_PEPPER: 'prod-phone-pepper-0123456789-abcdefghijklm',
    PAYOUT_ENC_KEY: Buffer.alloc(32, 1).toString('base64'),
    ADMIN_LOGINS: JSON.stringify({ 'a@b.c': await hashPassword('a-long-admin-pass') }),
    R2_ACCOUNT_ID: '',
    R2_ACCESS_KEY_ID: '',
    R2_SECRET_ACCESS_KEY: '',
    R2_BUCKET: '',
    R2_PRIVATE_BUCKET: '',
    SMS_PROVIDER: 'console',
    MSG91_AUTH_KEY: '',
    MSG91_TEMPLATE_ID: '',
    DEMO_OTP_PHONES: '',
    DEMO_OTP_CODE: '',
    ...FLAGS_OFF,
  };
}

const tryLoad = (o: Record<string, string>) => {
  resetEnvCache();
  try {
    loadEnv(o);
    return null;
  } catch (e) {
    return (e as Error).message;
  } finally {
    resetEnvCache();
  }
};

describe('production refuses global OTP bypass flags (#13)', () => {
  afterEach(() => {
    resetEnvCache();
    vi.restoreAllMocks();
  });

  it('boots with every bypass flag false', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(tryLoad(await prodBase())).toBeNull();
  });

  it.each(PROD_FORBIDDEN_OTP_FLAGS.flatMap((f) => [[f, 'true'], [f, '1']] as const))('fails boot when %s=%s', async (flag, v) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const msg = tryLoad({ ...(await prodBase()), [flag]: v });
    expect(msg).toContain(flag);
    expect(msg).toContain('must not be true in production');
  });

  it('the Jenkins pre-deploy check (validateEnvSafe) fails on the same condition, naming the flag only', async () => {
    expect(validateEnvSafe(await prodBase())).toEqual([]);
    const problems = validateEnvSafe({ ...(await prodBase()), DEMO_OTP_ANY_CODE: 'true', ALLOW_OTP_DEBUG: 'true' });
    expect(problems.some((p) => p.startsWith('DEMO_OTP_ANY_CODE:'))).toBe(true);
    expect(problems.some((p) => p.startsWith('ALLOW_OTP_DEBUG:'))).toBe(true);
  });

  it('keeps the narrow DEMO_OTP_PHONES allowlist working in production (warning only, no numbers logged)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(tryLoad({ ...(await prodBase()), DEMO_OTP_PHONES: '9000000001', DEMO_OTP_CODE: '4321' })).toBeNull();
    const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('DEMO_OTP_PHONES');
    expect(logged).not.toContain('9000000001');
    expect(logged).not.toContain('4321');
  });

  it('does not reject the flags outside production (dev / test keep working)', async () => {
    for (const NODE_ENV of ['development', 'test']) {
      expect(tryLoad({ ...(await prodBase()), NODE_ENV, ALLOW_OTP_DEBUG: 'true', DEMO_OTP_ANY_CODE: 'true' })).toBeNull();
    }
  });
});
