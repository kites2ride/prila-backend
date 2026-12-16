import { describe, expect, it } from 'vitest';
import { app, setupTestApp } from './helpers.js';
import { AdminAuditLog } from '../src/modules/app/model.js';
import { SupportConfig } from '../src/modules/support/model.js';

setupTestApp();

const PUB = '/api/v1/public/support-config';
const ADM = '/api/v1/admin/settings/support';

async function adminToken() {
  const login = await app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' } });
  return login.json().data.accessToken as string;
}

describe('support config', () => {
  it('public GET works without auth, auto-seeds, and is cacheable', async () => {
    await SupportConfig.deleteMany({});
    const res = await app.inject({ method: 'GET', url: PUB });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    const d = res.json().data;
    expect(Object.keys(d).sort()).toEqual([
      'customerSupportPhone', 'customerSupportWhatsApp', 'pilotSupportPhone', 'pilotSupportWhatsApp', 'supportHoursEn', 'supportHoursTe',
    ]);
    expect(d.supportHoursEn).toBe('8:00 AM – 10:00 PM');
    expect(await SupportConfig.countDocuments({ _id: 'default' })).toBe(1);
  });

  it('admin GET/PUT require admin auth', async () => {
    expect((await app.inject({ method: 'GET', url: ADM })).statusCode).toBe(401);
    expect((await app.inject({ method: 'PUT', url: ADM, payload: { pilotSupportPhone: '9876543210' } })).statusCode).toBe(401);
    const riderLike = app.jwt.sign({ sub: 'x', typ: 'access' });
    const r = await app.inject({ method: 'PUT', url: ADM, headers: { authorization: `Bearer ${riderLike}` }, payload: { pilotSupportPhone: '9876543210' } });
    expect([401, 403]).toContain(r.statusCode);
  });

  it('PUT normalizes numbers, persists, audits, and public GET reflects it', async () => {
    const h = { authorization: `Bearer ${await adminToken()}` };
    const res = await app.inject({
      method: 'PUT', url: ADM, headers: h,
      payload: { pilotSupportPhone: '98765 43210', pilotSupportWhatsApp: '+91 91234-56789', customerSupportPhone: '919876543211', customerSupportWhatsApp: '09876543212', supportHoursEn: ' 9 AM – 9 PM ' },
    });
    expect(res.statusCode).toBe(200);
    const d = res.json().data;
    expect(d.pilotSupportPhone).toBe('+919876543210');
    expect(d.pilotSupportWhatsApp).toBe('+919123456789');
    expect(d.customerSupportPhone).toBe('+919876543211');
    expect(d.customerSupportWhatsApp).toBe('+919876543212');
    expect(d.supportHoursEn).toBe('9 AM – 9 PM');
    expect(d.updatedByAdminId).toBe('ops@prila.local');
    expect(d.updatedAt).toBeTruthy();
    const get = await app.inject({ method: 'GET', url: ADM, headers: h });
    expect(get.json().data.pilotSupportPhone).toBe('+919876543210');
    const pub = await app.inject({ method: 'GET', url: PUB });
    expect(pub.json().data.customerSupportPhone).toBe('+919876543211');
    expect(pub.json().data.updatedAt).toBeUndefined();
    expect(await AdminAuditLog.countDocuments({ action: 'support.update' })).toBe(1);
  });

  it('PUT rejects empty, malformed and empty-body input with 400', async () => {
    const h = { authorization: `Bearer ${await adminToken()}` };
    for (const payload of [
      { pilotSupportPhone: '' },
      { pilotSupportPhone: '   ' },
      { pilotSupportPhone: '12345' },
      { pilotSupportPhone: '5876543210' },
      { customerSupportWhatsApp: 'abcdefghij' },
      { customerSupportPhone: '+449876543210' },
      { supportHoursEn: '' },
      {},
    ]) {
      const res = await app.inject({ method: 'PUT', url: ADM, headers: h, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });
});
