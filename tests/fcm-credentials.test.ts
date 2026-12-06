import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveServiceAccount } from '../src/modules/push/service.js';

const account = { type: 'service_account', project_id: 'demo', client_email: 'x@demo.iam.gserviceaccount.com' };

function dirWith(name: string) {
  const dir = mkdtempSync(join(tmpdir(), 'fcm-'));
  writeFileSync(join(dir, name), JSON.stringify(account));
  return dir;
}

describe('Firebase service account resolution', () => {
  it('uses inline JSON first (raw or base64)', () => {
    const raw = resolveServiceAccount({ inlineJson: JSON.stringify(account), path: '/nope' });
    expect(raw?.from).toBe('FIREBASE_SERVICE_ACCOUNT_JSON');
    const b64 = resolveServiceAccount({ inlineJson: Buffer.from(JSON.stringify(account)).toString('base64') });
    expect(b64?.json.project_id).toBe('demo');
  });

  it('uses the configured path when the file exists', () => {
    const dir = dirWith('sa.json');
    const r = resolveServiceAccount({ path: join(dir, 'sa.json'), cwd: tmpdir(), production: true });
    expect(r?.json.project_id).toBe('demo');
    expect(r?.from).toContain('sa.json');
  });

  it('falls back to a local *firebase-adminsdk*.json only with the explicit dev opt-in', () => {
    const dir = dirWith('prila-demo-firebase-adminsdk-abc.json');
    const r = resolveServiceAccount({ path: '/run/secrets/does-not-exist.json', cwd: dir, production: false, allowLocalDiscovery: true });
    expect(r?.from).toContain('(local dev)');
  });

  it('never auto-loads a key lying in the working directory without the opt-in', () => {
    const dir = dirWith('prila-demo-firebase-adminsdk-abc.json');
    expect(resolveServiceAccount({ path: '/missing.json', cwd: dir, production: false })).toBeNull();
  });

  it('never scans the working directory in production', () => {
    const dir = dirWith('prila-demo-firebase-adminsdk-abc.json');
    expect(resolveServiceAccount({ path: '/missing.json', cwd: dir, production: true })).toBeNull();
  });

  it('returns null (FCM disabled) when nothing is configured', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fcm-empty-'));
    expect(resolveServiceAccount({ cwd: dir, production: false })).toBeNull();
  });
});
