import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { loadEnv, resetEnvCache, validateEnvSafe } from '../src/config/env.js';
import { hashPassword } from '../src/lib/password.js';

const JWT = 'prod-jwt-secret-0123456789-abcdefghijklmnop';
const SHARE = 'prod-share-secret-0123456789-abcdefghijklm';
const QUOTE = 'prod-quote-secret-0123456789-abcdefghijklm';

async function prodBase(): Promise<Record<string, string>> {
  return {
    NODE_ENV: 'production',
    MONGODB_URI: 'mongodb://127.0.0.1/x',
    JWT_SECRET: JWT,
    SHARE_TOKEN_SECRET: SHARE,
    QUOTE_TOKEN_SECRET: QUOTE,
    PHONE_HISTORY_PEPPER: 'prod-phone-pepper-0123456789-abcdefghijklm',
    PAYOUT_ENC_KEY: Buffer.alloc(32, 1).toString('base64'),
    ADMIN_LOGINS: JSON.stringify({ 'a@b.c': await hashPassword('a-long-admin-pass') }),
    R2_ACCOUNT_ID: '',
    R2_ACCESS_KEY_ID: '',
    R2_SECRET_ACCESS_KEY: '',
    R2_BUCKET: '',
    R2_PRIVATE_BUCKET: '',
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

describe('production secrets', () => {
  afterEach(() => resetEnvCache());

  it('accepts a correct production env', async () => {
    expect(tryLoad(await prodBase())).toBeNull();
  });

  it.each([
    ['short', 'a'.repeat(31)],
    ['placeholder', 'change-me-to-a-long-random-string'],
    ['placeholder with padding', 'Change-Me-' + 'x'.repeat(30)],
    ['changeme padded', 'changeme' + '0'.repeat(30)],
  ])('rejects a %s JWT_SECRET', async (_n, v) => {
    expect(tryLoad({ ...(await prodBase()), JWT_SECRET: v })).toContain('JWT_SECRET');
  });

  it('does not enforce the 32-char rule outside production', async () => {
    expect(tryLoad({ ...(await prodBase()), NODE_ENV: 'development', JWT_SECRET: 'short-but-16-chars!' })).toBeNull();
  });

  it('requires SHARE_TOKEN_SECRET and QUOTE_TOKEN_SECRET (missing, short)', async () => {
    const b = await prodBase();
    expect(tryLoad({ ...b, SHARE_TOKEN_SECRET: '' })).toContain('SHARE_TOKEN_SECRET');
    expect(tryLoad({ ...b, QUOTE_TOKEN_SECRET: 'x'.repeat(31) })).toContain('QUOTE_TOKEN_SECRET');
  });

  it('requires PHONE_HISTORY_PEPPER in production (missing, short, same as JWT)', async () => {
    const b = await prodBase();
    expect(tryLoad({ ...b, PHONE_HISTORY_PEPPER: '' })).toContain('PHONE_HISTORY_PEPPER');
    expect(tryLoad({ ...b, PHONE_HISTORY_PEPPER: 'x'.repeat(31) })).toContain('PHONE_HISTORY_PEPPER');
    expect(tryLoad({ ...b, PHONE_HISTORY_PEPPER: JWT })).toContain('PHONE_HISTORY_PEPPER must differ');
    expect(tryLoad({ ...b, NODE_ENV: 'development', PHONE_HISTORY_PEPPER: '' })).toBeNull();
  });

  it('requires all three secrets to differ', async () => {
    const b = await prodBase();
    expect(tryLoad({ ...b, SHARE_TOKEN_SECRET: JWT })).toContain('SHARE_TOKEN_SECRET must differ');
    expect(tryLoad({ ...b, QUOTE_TOKEN_SECRET: SHARE })).toContain('QUOTE_TOKEN_SECRET must differ');
  });

  it('validateEnvSafe names the variable but never echoes the value', async () => {
    const problems = validateEnvSafe({ ...(await prodBase()), JWT_SECRET: 'short-secret-value-xyz' });
    expect(problems.join(' ')).toContain('JWT_SECRET');
    expect(problems.join(' ')).not.toContain('short-secret-value-xyz');
  });

  it('requires a distinct R2_PRIVATE_BUCKET when R2 is configured', async () => {
    const r2 = { R2_ACCOUNT_ID: 'acc', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's', R2_BUCKET: 'pub' };
    const b = { ...(await prodBase()), ...r2 };
    expect(tryLoad(b)).toContain('R2_PRIVATE_BUCKET');
    expect(tryLoad({ ...b, R2_PRIVATE_BUCKET: 'pub' })).toContain('R2_PRIVATE_BUCKET must differ');
    expect(tryLoad({ ...b, R2_PRIVATE_BUCKET: 'priv' })).toBeNull();
  });
});

describe('dev fallbacks', () => {
  it('derive domain-separated secrets, never the raw JWT secret', async () => {
    resetEnvCache();
    const e = loadEnv({
      NODE_ENV: 'test',
      MONGODB_URI: 'mongodb://x',
      JWT_SECRET: 'dev-jwt-secret-0123456789',
      SHARE_TOKEN_SECRET: '',
      QUOTE_TOKEN_SECRET: '',
      ADMIN_LOGINS: '{"a@b.c":"secret1"}',
      R2_BUCKET: 'pub',
      R2_PRIVATE_BUCKET: '',
    });
    expect(e.SHARE_TOKEN_SECRET).not.toBe(e.JWT_SECRET);
    expect(e.SHARE_TOKEN_SECRET).not.toBe(e.QUOTE_TOKEN_SECRET);
    expect(e.SHARE_TOKEN_SECRET).toBe(createHmac('sha256', 'dev-jwt-secret-0123456789').update('prila:share-token:v1').digest('hex'));
    expect(e.R2_PRIVATE_BUCKET).toBe('pub'); // dev default
    resetEnvCache();
  });
});
