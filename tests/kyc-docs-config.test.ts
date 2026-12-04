import { describe, expect, it } from 'vitest';
import { app, setupTestApp } from './helpers.js';
import { ConfigSingleton } from '../src/modules/app/model.js';
import { resolveDocs } from '../src/modules/kyc/docs.js';

setupTestApp();

async function admin() {
  const r = await app.inject({ method: 'POST', url: '/api/v1/admin/login', payload: { email: 'ops@prila.local', password: 'adminpass' } });
  return { authorization: `Bearer ${r.json().data.accessToken}` };
}

describe('KYC docs: one source of truth', () => {
  it('admin sees the real pilot list even when the stored config is the stale 5-doc one', async () => {
    const h = await admin();
    const stale = [
      { id: 'dl', label: 'Driving licence', required: true },
      { id: 'rc', label: 'RC', required: true },
      { id: 'id', label: 'ID', required: true },
      { id: 'selfie', label: 'Selfie', required: true },
      { id: 'bank', label: 'Bank', required: true },
    ];
    await ConfigSingleton.updateOne(
      { key: 'app_config_pilot' },
      { $set: { 'value.kycDocumentsByVehicle': { bike: stale, parcel: stale } } },
      { upsert: true },
    );
    const r = await app.inject({ method: 'GET', url: '/api/v1/admin/config/app_config_pilot', headers: h });
    const kyc = r.json().data.value.kycDocumentsByVehicle;
    expect(Object.keys(kyc).sort()).toEqual(['auto', 'bike', 'logistics']); // no parcel
    const ids = kyc.bike.map((d: { id: string }) => d.id);
    expect(ids).toEqual(['selfie', 'dl', 'rc', 'vehicle_photo', 'insurance', 'aadhaar', 'pan']);
    expect(ids).not.toContain('bank');
    expect(kyc.bike.find((d: { id: string }) => d.id === 'aadhaar')).toMatchObject({ sides: 2, required: true });
    expect(kyc.bike.find((d: { id: string }) => d.id === 'pan').required).toBe(false);
    // the pilot app resolves to exactly the same list
    expect(resolveDocs('bike', stale).map((d) => d.id)).toEqual(ids);
  });

  it('rejects unknown doc ids (bank) and the parcel vehicle on save', async () => {
    const h = await admin();
    const cur = (await app.inject({ method: 'GET', url: '/api/v1/admin/config/app_config_pilot', headers: h })).json().data;
    const patch = (kyc: unknown) =>
      app.inject({
        method: 'PATCH', url: '/api/v1/admin/config/app_config_pilot', headers: h,
        payload: { expectedVersion: cur.version, value: { ...cur.value, kycDocumentsByVehicle: kyc } },
      });
    expect((await patch(cur.value.kycDocumentsByVehicle)).statusCode).toBe(200); // same body shape, valid docs
    expect((await patch({ bike: [{ id: 'bank', label: 'Bank', required: true }] })).statusCode).toBe(400);
    expect((await patch({ parcel: [{ id: 'dl', label: 'DL', required: true }] })).statusCode).toBe(400);
  });

  it('legacy parcel pilots still resolve the bike document list', () => {
    expect(resolveDocs('parcel', undefined).map((d) => d.id)).toEqual(resolveDocs('bike', undefined).map((d) => d.id));
  });
});
