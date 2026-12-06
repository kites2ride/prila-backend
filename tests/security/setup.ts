/**
 * Hard network/credential isolation for the security probes (loaded for every probe file).
 *  - firebase-admin is replaced so FCM can never initialise, even though src/modules/push/service.ts
 *    auto-discovers a *firebase-adminsdk*.json in the working directory (local-dev fallback).
 *  - global fetch is replaced so Google Maps / any HTTP client call fails loudly instead of leaving the machine.
 */
import { vi } from 'vitest';

vi.mock('firebase-admin/app', () => ({
  getApps: () => [],
  getApp: () => {
    throw new Error('FCM blocked in security probes');
  },
  initializeApp: () => {
    throw new Error('FCM blocked in security probes');
  },
  cert: () => ({}),
}));
vi.mock('firebase-admin/messaging', () => ({
  getMessaging: () => {
    throw new Error('FCM blocked in security probes');
  },
}));

globalThis.fetch = (async (input: unknown) => {
  throw new Error(`Outbound network blocked in security probes: ${String(input)}`);
}) as typeof fetch;
