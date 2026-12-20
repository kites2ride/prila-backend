import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { env } from '../config/env.js';
import { AppError } from './errors.js';

/**
 * AES-256-GCM for values we must read back later (payout bank account numbers).
 * Key: PAYOUT_ENC_KEY = base64 of 32 random bytes (`openssl rand -base64 32`).
 * Stored format: `v1.<iv b64>.<tag b64>.<ciphertext b64>`.
 */
export interface SecretBoxOptions {
  /** When PAYOUT_ENC_KEY is unset, derive a domain-separated key from JWT_SECRET instead of failing (e.g. ride PINs, which must never block booking). */
  derivedFallback?: string;
}

function key(opts?: SecretBoxOptions): Buffer {
  const raw = env().PAYOUT_ENC_KEY;
  const k = raw ? Buffer.from(raw, 'base64') : Buffer.alloc(0);
  if (k.length !== 32 && opts?.derivedFallback) {
    return createHmac('sha256', env().JWT_SECRET).update(opts.derivedFallback).digest();
  }
  if (k.length !== 32) throw new AppError('PAYOUT_DISABLED', 'Bank payout setup is not available right now', 503);
  return k;
}

export function payoutEncryptionReady(): boolean {
  const raw = env().PAYOUT_ENC_KEY;
  return !!raw && Buffer.from(raw, 'base64').length === 32;
}

export function encryptSecret(plain: string, opts?: SecretBoxOptions): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(opts), iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join('.');
}

export function decryptSecret(stored: string, opts?: SecretBoxOptions): string {
  const [v, iv, tag, ct] = stored.split('.');
  if (v !== 'v1' || !iv || !tag || !ct) throw new Error('Unsupported secret format');
  const d = createDecipheriv('aes-256-gcm', key(opts), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}
