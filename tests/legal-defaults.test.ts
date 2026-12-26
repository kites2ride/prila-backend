import { describe, expect, it } from 'vitest';
import { ConfigSingleton } from '../src/modules/app/model.js';
import { DEFAULT_LEGAL_URLS, ensureLegalUrls } from '../src/modules/app/legalDefaults.js';
import { app, setupTestApp } from './helpers.js';

setupTestApp();

async function support() {
  return (await ConfigSingleton.findOne({ key: 'support' }).lean())?.value as Record<string, unknown> | undefined;
}

describe('legal URL defaults (pre-filled admin settings)', () => {
  it('fills blank Terms / Privacy and the bootstrap sends them to both apps', async () => {
    await ConfigSingleton.updateOne({ key: 'support' }, { $set: { 'value.termsUrl': '', 'value.privacyUrl': '' } }, { upsert: true });
    expect(await ensureLegalUrls()).toEqual(['termsUrl', 'privacyUrl']);
    expect(await support()).toMatchObject(DEFAULT_LEGAL_URLS);
    for (const a of ['customer', 'pilot']) {
      const res = await app.inject({ method: 'GET', url: `/api/v1/app/bootstrap?app=${a}&platform=android` });
      expect(res.json().data.support).toMatchObject(DEFAULT_LEGAL_URLS);
    }
  });

  it('never overwrites a URL an admin saved, and keeps other support fields', async () => {
    await ConfigSingleton.updateOne(
      { key: 'support' },
      { $set: { 'value.termsUrl': 'https://ops.example/terms', 'value.privacyUrl': '', 'value.sosNumbers': ['100'] } },
      { upsert: true },
    );
    expect(await ensureLegalUrls()).toEqual(['privacyUrl']);
    expect(await support()).toMatchObject({ termsUrl: 'https://ops.example/terms', privacyUrl: DEFAULT_LEGAL_URLS.privacyUrl, sosNumbers: ['100'] });
    expect(await ensureLegalUrls()).toEqual([]);
  });

  it('creates the support settings when they were never seeded', async () => {
    await ConfigSingleton.deleteOne({ key: 'support' });
    expect(await ensureLegalUrls()).toEqual(['termsUrl', 'privacyUrl']);
    expect(await support()).toMatchObject({ ...DEFAULT_LEGAL_URLS, sosNumbers: ['112'] });
  });
});
