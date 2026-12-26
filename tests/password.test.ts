import { beforeAll, describe, expect, it } from 'vitest';
import { loadEnv, resetEnvCache } from '../src/config/env.js';
import { app, setupTestApp } from './helpers.js';
import { hashPassword, isHashed, verifyPassword } from '../src/lib/password.js';

describe('password hashing', () => {
  it('hashes with a random salt and verifies', async () => {
    const a = await hashPassword('correct horse battery');
    const b = await hashPassword('correct horse battery');
    expect(isHashed(a)).toBe(true);
    expect(a).not.toBe(b);
    expect(a).not.toContain('correct horse');
    expect(await verifyPassword('correct horse battery', a)).toBe(true);
    expect(await verifyPassword('wrong', a)).toBe(false);
  });

  it('rejects malformed hashes without throwing', async () => {
    expect(await verifyPassword('x', 'plaintext')).toBe(false);
    expect(await verifyPassword('x', 'scrypt$1$2$3$4')).toBe(false);
    expect(await verifyPassword('x', 'scrypt$abc$8$1$AAAA$AAAA')).toBe(false);
  });
});

const login = (email: string, password: string) =>
  app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email, password } });

describe('admin login with hashed passwords', () => {
  setupTestApp();
  beforeAll(async () => {
    const hash = await hashPassword('a-long-admin-pass');
    resetEnvCache();
    loadEnv({
      NODE_ENV: 'test',
      MONGODB_URI: 'mongodb://127.0.0.1/unused',
      JWT_SECRET: 'test-jwt-secret-key-32chars!!',
      ADMIN_LOGINS: JSON.stringify({ 'ops@prila.local': hash }),
      LOG_LEVEL: 'silent',
    });
  });

  it('accepts the right password and rejects wrong password and unknown email identically', async () => {
    expect((await login('ops@prila.local', 'a-long-admin-pass')).statusCode).toBe(200);
    const wrong = await login('ops@prila.local', 'nope-nope-nope');
    const unknown = await login('who@prila.local', 'a-long-admin-pass');
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json()).toEqual(unknown.json());
  });
});

describe('production env', () => {
  const base = {
    MONGODB_URI: 'mongodb://127.0.0.1/x',
    JWT_SECRET: 'prod-jwt-secret-0123456789-abcdefghijklmnop',
    SHARE_TOKEN_SECRET: 'prod-share-secret-0123456789-abcdefghijklm',
    QUOTE_TOKEN_SECRET: 'prod-quote-secret-0123456789-abcdefghijklm',
    PHONE_HISTORY_PEPPER: 'prod-phone-pepper-0123456789-abcdefghijklm',
    NODE_ENV: 'production',
    R2_ACCOUNT_ID: '',
    R2_BUCKET: '',
    R2_PRIVATE_BUCKET: '',
    PAYOUT_ENC_KEY: Buffer.alloc(32, 1).toString('base64'),
  };
  it('refuses plaintext admin passwords', () => {
    resetEnvCache();
    expect(() => loadEnv({ ...base, ADMIN_LOGINS: JSON.stringify({ 'a@b.c': 'plaintext-pass' }) })).toThrow();
  });
  it('accepts hashed ones', async () => {
    resetEnvCache();
    const hash = await hashPassword('a-long-admin-pass');
    expect(() => loadEnv({ ...base, ADMIN_LOGINS: JSON.stringify({ 'a@b.c': hash }) })).not.toThrow();
    resetEnvCache();
  });
});
