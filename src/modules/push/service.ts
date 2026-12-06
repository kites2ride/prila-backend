import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import { env } from '../../config/env.js';

export type MulticastResponse = {
  successCount: number;
  failureCount: number;
  responses: Array<{ success: boolean; error?: { code?: string } }>;
};

type Messaging = {
  send: (msg: unknown) => Promise<string>;
  sendEachForMulticast?: (msg: unknown) => Promise<MulticastResponse>;
};

let messaging: Messaging | null = null;
let initAttempted = false;
let fcmLog: FastifyBaseLogger | null = null;

/** FCM handle for the notification engine (null in dev without a service account). */
export function getMessaging(): Messaging | null {
  return messaging;
}
/** Tests only: swap the FCM client for a fake. */
export function _setMessagingForTests(m: Messaging | null): void {
  messaging = m;
}
export function getFcmLog(): FastifyBaseLogger | null {
  return fcmLog;
}

export type ServiceAccountSource = { json: Record<string, unknown>; from: string };

/**
 * Finds the Firebase service account the same way on a laptop and in Docker, first hit wins:
 *  1. FIREBASE_SERVICE_ACCOUNT_JSON (raw or base64 JSON in an env var / CI secret)
 *  2. FIREBASE_SERVICE_ACCOUNT_PATH, if that file exists
 *  3. /run/secrets/firebase-adminsdk.json (Docker / Swarm secret)
 *  4. a `*firebase-adminsdk*.json` file in the working directory: ONLY when FCM_LOCAL_DISCOVERY=true (local dev),
 *     never in production and never implicitly (so tests / a stray run can't pick up a real key)
 */
export function resolveServiceAccount(opts: {
  inlineJson?: string;
  path?: string;
  cwd?: string;
  production?: boolean;
  /** Explicit opt-in for step 4. */
  allowLocalDiscovery?: boolean;
}): ServiceAccountSource | null {
  const parse = (text: string) => {
    const t = text.trim();
    const raw = t.startsWith('{') ? t : Buffer.from(t, 'base64').toString('utf8');
    return JSON.parse(raw) as Record<string, unknown>;
  };
  if (opts.inlineJson?.trim()) return { json: parse(opts.inlineJson), from: 'FIREBASE_SERVICE_ACCOUNT_JSON' };
  const candidates = [opts.path, '/run/secrets/firebase-adminsdk.json'].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    if (existsSync(p)) return { json: parse(readFileSync(p, 'utf8')), from: p };
  }
  if (!opts.production && opts.allowLocalDiscovery) {
    const dir = opts.cwd ?? process.cwd();
    const local = readdirSync(dir).find((f) => /firebase-adminsdk.*\.json$/i.test(f));
    if (local) return { json: parse(readFileSync(join(dir, local), 'utf8')), from: `./${local} (local dev)` };
  }
  return null;
}

export function initFcm(log: FastifyBaseLogger): void {
  if (initAttempted) return;
  initAttempted = true;
  fcmLog = log;
  let source: ServiceAccountSource | null = null;
  try {
    source = resolveServiceAccount({
      inlineJson: env().FIREBASE_SERVICE_ACCOUNT_JSON,
      path: env().FIREBASE_SERVICE_ACCOUNT_PATH,
      production: env().NODE_ENV === 'production',
      allowLocalDiscovery: env().FCM_LOCAL_DISCOVERY && env().NODE_ENV === 'development',
    });
  } catch (err) {
    log.warn({ err }, 'FCM disabled — service account found but could not be read');
    return;
  }
  if (!source) {
    log.warn(
      'FCM disabled — no service account found (set FIREBASE_SERVICE_ACCOUNT_JSON, or FIREBASE_SERVICE_ACCOUNT_PATH, or mount /run/secrets/firebase-adminsdk.json)',
    );
    return;
  }
  const { json, from } = source;
  void (async () => {
    try {
      // Modular firebase-admin entry points: the legacy default export has no `credential` under ESM.
      const appMod = await import('firebase-admin/app');
      const msgMod = await import('firebase-admin/messaging');
      const app = appMod.getApps().length
        ? appMod.getApp()
        : appMod.initializeApp({ credential: appMod.cert(json as never) });
      messaging = msgMod.getMessaging(app) as unknown as Messaging;
      log.info({ source: from }, 'FCM initialized');
    } catch (err) {
      log.warn({ err }, 'FCM init failed — continuing with no-op');
      messaging = null;
    }
  })();
}

export async function sendPush(input: {
  token?: string;
  topic?: string;
  title: string;
  body: string;
  data?: Record<string, string>;
  silent?: boolean;
  /** Custom alert sound — Android channel + file in res/raw, iOS bundled file. */
  sound?: { androidChannelId: string; androidSound: string; iosSound: string };
  /** Android channel for the system-drawn notification (topic pushes while the app is in the background). */
  channelId?: string;
}): Promise<{ ok: boolean; id?: string; reason?: string }> {
  if (!messaging) return { ok: false, reason: 'fcm_disabled' };
  const message: Record<string, unknown> = {
    data: input.data,
  };
  if (!input.silent) {
    message.notification = { title: input.title, body: input.body };
  }
  if (input.sound && !input.silent) {
    message.android = {
      priority: 'high',
      notification: { channelId: input.sound.androidChannelId, sound: input.sound.androidSound },
    };
    message.apns = {
      headers: { 'apns-priority': '10' },
      payload: { aps: { sound: input.sound.iosSound } },
    };
  }
  if (input.channelId && !input.sound && !input.silent) {
    message.android = { priority: 'high', notification: { channelId: input.channelId } };
  }
  if (input.token) message.token = input.token;
  if (input.topic) message.topic = input.topic;
  const id = await messaging.send(message);
  return { ok: true, id };
}
