import { describe, expect, it } from 'vitest';
import { app, setupTestApp } from './helpers.js';

setupTestApp();

async function riderToken(phone: string): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/request', payload: { phone, app: 'customer' } });
  const code = r.json().data.debugCode as string;
  const v = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/verify', payload: { phone, app: 'customer', code } });
  return v.json().data.accessToken as string;
}

const presign = (token: string, body: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/api/v1/uploads/presign', headers: { authorization: `Bearer ${token}` }, payload: body });

describe('/uploads/presign hardening', () => {
  it('requires sizeBytes and rejects oversize before touching storage', async () => {
    const t = await riderToken('9555555501');
    const missing = await presign(t, { folder: 'student', contentType: 'image/jpeg' });
    expect(missing.statusCode).toBe(400);
    const big = await presign(t, { folder: 'student', contentType: 'image/jpeg', sizeBytes: 50 * 1024 * 1024 });
    expect(big.statusCode).toBe(400);
  });

  it('rate-limits presign to 20/min per user (others unaffected)', async () => {
    const a = await riderToken('9555555510');
    const b = await riderToken('9555555511');
    const body = { folder: 'student', contentType: 'image/jpeg', sizeBytes: 1000 };
    for (let i = 0; i < 20; i++) {
      // R2 is not configured in tests: 503 UPLOADS_DISABLED, but every call still counts against the limit.
      expect((await presign(a, body)).statusCode).not.toBe(429);
    }
    const limited = await presign(a, body);
    expect(limited.statusCode).toBe(429);
    expect((await presign(b, body)).statusCode).not.toBe(429);
  });
});
