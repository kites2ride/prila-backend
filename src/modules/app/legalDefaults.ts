import type { FastifyBaseLogger } from 'fastify';
import { configCache } from '../../lib/cache.js';
import { defaultSupport } from '../../seeds/defaults.js';
import { ConfigSingleton } from './model.js';

/** Prila's published legal pages. Pre-filled into Admin → Settings → Legal; ops can change them there any time. */
export const DEFAULT_LEGAL_URLS = {
  termsUrl: 'https://prila.in/terms',
  privacyUrl: 'https://prila.in/privacy',
} as const;

const blank = (field: string) => ({ $or: [{ [field]: { $exists: false } }, { [field]: null }, { [field]: '' }] });

/**
 * Boot step: fill `support.termsUrl` / `support.privacyUrl` when they are blank, exactly as if ops had saved them in
 * the admin panel. Never overwrites a value an admin typed. Creates the `support` doc if it was never seeded.
 * Returns the fields it filled.
 */
export async function ensureLegalUrls(log?: FastifyBaseLogger): Promise<string[]> {
  const filled: string[] = [];
  const exists = await ConfigSingleton.exists({ key: 'support' });
  if (!exists) {
    try {
      await ConfigSingleton.create({ key: 'support', value: { ...defaultSupport, ...DEFAULT_LEGAL_URLS } });
      filled.push('termsUrl', 'privacyUrl');
    } catch (err) {
      // Another instance created it first: fall through and fill blanks on that doc.
      if ((err as { code?: number }).code !== 11000) throw err;
    }
  }
  if (filled.length === 0) {
    for (const [field, url] of Object.entries(DEFAULT_LEGAL_URLS)) {
      const res = await ConfigSingleton.updateOne(
        { key: 'support', ...blank(`value.${field}`) },
        { $set: { [`value.${field}`]: url }, $inc: { version: 1 } },
      );
      if (res.modifiedCount > 0) filled.push(field);
    }
  }
  if (filled.length > 0) {
    configCache.invalidate('cfg:support');
    configCache.invalidatePrefix('bootstrap:');
    log?.info({ filled }, 'Legal URLs pre-filled with Prila defaults (editable in Admin → Settings → Legal)');
  }
  return filled;
}
