import { Types } from 'mongoose';
import { env } from '../../config/env.js';
import { Pilot, Rider } from '../auth/model.js';
import { Ride } from '../rides/model.js';
import { AppNotification } from './inbox.js';
import { AppError } from '../../lib/errors.js';
import { applyAreaFilter, hasArea } from './area.js';
import { DeviceToken, NotificationCampaign, NotificationSendLog, type AreaFilter, type CampaignAudience } from './model.js';
import { getFcmLog, getMessaging, type MulticastResponse } from './service.js';

/* ───────────────────────── channels ───────────────────────── */

export const CHANNELS = {
  rideUpdates: 'prila_ride_updates_v1',
  liveTrip: 'prila_live_trip_v1',
  chat: 'prila_chat_v1',
  offers: 'prila_offers_v1',
  safety: 'prila_safety_v1',
  pilotIncoming: 'prila_pilot_incoming_v1',
  pilotTrips: 'prila_pilot_trips_v1',
  pilotChat: 'prila_pilot_chat_v1',
  pilotAccount: 'prila_pilot_account_v1',
} as const;

/* ───────────────────────── FCM message builder (pure) ───────────────────────── */

/**
 * urgent_data : data-only, high priority, short TTL (incoming ride request / dismiss).
 * realtime    : visible notification, high priority (ride status, chat, SOS).
 * live        : collapsible updates (ETA / progress) — a newer one replaces the queued older one.
 * promo       : normal priority, 24h TTL, optional banner image.
 */
export type PushKind = 'urgent_data' | 'realtime' | 'live' | 'promo';

export type PushSpec = {
  kind: PushKind;
  title?: string;
  body?: string;
  imageUrl?: string | null;
  channelId?: string;
  data?: Record<string, unknown>;
  /** Milliseconds. Defaults per kind. */
  ttlMs?: number;
  collapseKey?: string;
  /** Custom alert sound for `realtime` (Android: file in res/raw, iOS: bundled file). Default sound otherwise. */
  sound?: { android?: string; ios?: string };
};

const DEFAULT_TTL: Record<PushKind, number> = {
  urgent_data: 22_000,
  realtime: 4 * 60 * 60 * 1000,
  live: 60_000,
  promo: 86_400_000,
};

/** FCM data values must all be strings. */
export function stringifyData(data: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(data ?? {})) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
  return out;
}

export function buildFcmMessage(spec: PushSpec): Record<string, unknown> {
  const data = stringifyData(spec.data);
  const ttl = spec.ttlMs ?? DEFAULT_TTL[spec.kind];
  const android: Record<string, unknown> = { ttl };
  const apnsHeaders: Record<string, string> = {};
  const message: Record<string, unknown> = { data };

  switch (spec.kind) {
    case 'urgent_data':
      // No top-level `notification`: Android must wake our background handler (ringtone, overlay).
      android.priority = 'high';
      if (spec.title) {
        // A NEW ride offer. iOS must alert right away even when the pilot app is backgrounded, and Apple only allows
        // priority 10 for alert pushes (a `background` push with priority 10 is rejected). So iOS gets a
        // Time-Sensitive alert (breaks through Focus / scheduled summary); content-available still wakes the app.
        // The alert lives only under `apns`, so Android stays data-only. Needs the app's Time Sensitive capability.
        apnsHeaders['apns-push-type'] = 'alert';
        apnsHeaders['apns-priority'] = '10';
        message.apns = {
          headers: apnsHeaders,
          payload: {
            aps: {
              alert: { title: spec.title, body: spec.body ?? '' },
              sound: spec.sound?.ios ?? 'default',
              'interruption-level': 'time-sensitive',
              'content-available': 1,
            },
          },
        };
      } else {
        // Silent control pushes (e.g. "stop ringing"): background pushes may only use priority 5.
        apnsHeaders['apns-push-type'] = 'background';
        apnsHeaders['apns-priority'] = '5';
        message.apns = { headers: apnsHeaders, payload: { aps: { 'content-available': 1 } } };
      }
      break;
    case 'realtime':
    case 'live':
      android.priority = 'high';
      apnsHeaders['apns-priority'] = '10';
      if (spec.kind === 'live' && spec.collapseKey) {
        android.collapseKey = spec.collapseKey;
        apnsHeaders['apns-collapse-id'] = spec.collapseKey;
      }
      message.notification = { title: spec.title, body: spec.body };
      android.notification = { channelId: spec.channelId, ...(spec.sound?.android ? { sound: spec.sound.android } : {}) };
      message.apns = { headers: apnsHeaders, payload: { aps: { sound: spec.sound?.ios ?? 'default' } } };
      break;
    case 'promo':
      android.priority = 'normal';
      apnsHeaders['apns-priority'] = '5';
      message.notification = {
        title: spec.title,
        body: spec.body,
        ...(spec.imageUrl ? { imageUrl: spec.imageUrl } : {}),
      };
      android.notification = {
        channelId: spec.channelId ?? CHANNELS.offers,
        ...(spec.imageUrl ? { imageUrl: spec.imageUrl } : {}),
      };
      message.apns = {
        headers: apnsHeaders,
        payload: { aps: { sound: 'default', ...(spec.imageUrl ? { 'mutable-content': 1 } : {}) } },
        ...(spec.imageUrl ? { fcmOptions: { imageUrl: spec.imageUrl } } : {}),
      };
      break;
  }
  message.android = android;
  return message;
}

/* ───────────────────────── sending + dead-token cleanup ───────────────────────── */

const DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

export async function removeDeadTokens(tokens: string[]): Promise<void> {
  if (!tokens.length) return;
  await Promise.all([
    DeviceToken.deleteMany({ token: { $in: tokens } }),
    Rider.updateMany({ 'devices.pushToken': { $in: tokens } }, { $pull: { devices: { pushToken: { $in: tokens } } } }),
    Pilot.updateMany({ 'devices.pushToken': { $in: tokens } }, { $pull: { devices: { pushToken: { $in: tokens } } } }),
  ]);
}

export type SendSummary = { targeted: number; success: number; failure: number; disabled?: boolean };

/** Multicast in chunks of 500. Never throws: push is best-effort. */
export async function sendToTokens(tokens: string[], spec: PushSpec): Promise<SendSummary> {
  const unique = [...new Set(tokens.filter(Boolean))];
  const summary: SendSummary = { targeted: unique.length, success: 0, failure: 0 };
  if (!unique.length) return summary;
  // Never send a visible push with no text: the phone would show a bare app name ("Prila").
  if (spec.kind !== 'urgent_data' && !s(spec.title).trim() && !s(spec.body).trim()) {
    getFcmLog()?.warn({ kind: spec.kind, type: spec.data?.type }, 'push skipped: empty title and body');
    return { ...summary, failure: unique.length };
  }
  const base = buildFcmMessage(spec);
  const messaging = getMessaging();
  if (!messaging) {
    // Dev fallback: no FCM credentials. The inbox row is still written by the caller.
    getFcmLog()?.info({ kind: spec.kind, tokens: unique.length, message: base }, 'FCM disabled — payload not sent');
    return { ...summary, disabled: true };
  }
  const dead: string[] = [];
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    try {
      let res: MulticastResponse;
      if (messaging.sendEachForMulticast) {
        res = await messaging.sendEachForMulticast({ ...base, tokens: chunk });
      } else {
        const responses: MulticastResponse['responses'] = [];
        for (const token of chunk) {
          try {
            await messaging.send({ ...base, token });
            responses.push({ success: true });
          } catch (err) {
            responses.push({ success: false, error: { code: (err as { code?: string }).code } });
          }
        }
        res = {
          successCount: responses.filter((r) => r.success).length,
          failureCount: responses.filter((r) => !r.success).length,
          responses,
        };
      }
      summary.success += res.successCount;
      summary.failure += res.failureCount;
      res.responses.forEach((r, idx) => {
        if (!r.success && r.error?.code && DEAD_TOKEN_CODES.has(r.error.code)) dead.push(chunk[idx]!);
      });
    } catch (err) {
      summary.failure += chunk.length;
      getFcmLog()?.warn({ err }, 'FCM multicast failed');
    }
  }
  await removeDeadTokens(dead).catch(() => undefined);
  return summary;
}

/* ───────────────────────── token lookup ───────────────────────── */

type Role = 'rider' | 'pilot';
const tokenRole = (r: Role) => (r === 'pilot' ? 'pilot' : 'customer');

/** Tokens for one user: `device_tokens` first, plus legacy embedded devices (deduped). */
export async function tokensForUser(role: Role, userId: string, opts?: { promo?: boolean }): Promise<string[]> {
  const filter: Record<string, unknown> = {
    userId: new Types.ObjectId(userId),
    role: tokenRole(role),
    notificationsEnabled: true,
  };
  if (opts?.promo) filter.promoOptIn = true;
  const rows = await DeviceToken.find(filter).select('token').lean();
  const set = new Set(rows.map((r) => r.token));
  // Legacy fallback only for users who never registered in device_tokens (an opt-out must stay opted out).
  const hasAny = rows.length
    ? true
    : (await DeviceToken.exists({ userId: new Types.ObjectId(userId), role: tokenRole(role) })) !== null;
  if (!hasAny) {
    // Legacy users registered before device_tokens existed.
    const user =
      role === 'pilot'
        ? await Pilot.findById(userId).select('devices').lean()
        : await Rider.findById(userId).select('devices').lean();
    for (const d of (user?.devices ?? []) as Array<{ pushToken?: string }>) {
      if (d.pushToken) set.add(d.pushToken);
    }
  }
  return [...set];
}

/* ───────────────────────── event templates ───────────────────────── */

export type Category = 'ride' | 'chat' | 'offer' | 'earnings' | 'kyc' | 'safety' | 'account';
type Vars = Record<string, string | number | null | undefined>;

type Template = {
  role: Role;
  category: Category;
  channel: string;
  kind: PushKind;
  title: (v: Vars) => string;
  body: (v: Vars) => string;
  route?: string;
};

const joinParts = (parts: Array<string | undefined | false | null>, sep = ' • ') =>
  parts.filter((p): p is string => Boolean(p)).join(sep);
const s = (x: unknown) => (x === undefined || x === null ? '' : String(x));
const rupees = (v: Vars) => s(v.fare);

export const TEMPLATES = {
  RIDE_ASSIGNED: {
    role: 'rider', category: 'ride', channel: CHANNELS.rideUpdates, kind: 'realtime', route: 'ride',
    title: (v) => (v.pilotName ? `Captain ${v.pilotName} is on the way` : 'Your Captain is on the way'),
    body: (v) =>
      joinParts([
        s(v.vehicleModel),
        s(v.plate),
        v.eta ? `Arriving in ${v.eta} min` : '',
        v.otp ? `OTP: ${v.otp}` : '',
      ]) || 'Your Captain is on the way',
  },
  RIDE_NEARBY: {
    role: 'rider', category: 'ride', channel: CHANNELS.rideUpdates, kind: 'realtime', route: 'ride',
    title: () => 'Captain is almost there',
    body: (v) => (v.otp ? `Head to your pickup point. OTP: ${v.otp}` : 'Head to your pickup point.'),
  },
  RIDE_ARRIVED: {
    role: 'rider', category: 'ride', channel: CHANNELS.rideUpdates, kind: 'realtime', route: 'ride',
    title: () => 'Captain has arrived!',
    body: (v) => (v.otp ? `Share OTP ${v.otp} to start your trip.` : 'Your Captain is at the pickup point.'),
  },
  RIDE_STARTED: {
    role: 'rider', category: 'ride', channel: CHANNELS.rideUpdates, kind: 'realtime', route: 'ride',
    title: () => 'Trip started',
    body: (v) => joinParts([v.dropName ? `Heading to ${v.dropName}` : 'Your trip has started', v.dropTime ? `Est. drop ${v.dropTime}` : ''], '. '),
  },
  RIDE_COMPLETED: {
    role: 'rider', category: 'ride', channel: CHANNELS.rideUpdates, kind: 'realtime', route: 'ride_rate',
    title: (v) => (v.fare ? `Trip completed • ₹${rupees(v)}` : 'Trip completed'),
    body: (v) => `Thanks for riding with Prila.${v.pilotName ? ` Tap to rate ${v.pilotName}.` : ''}`,
  },
  RIDE_CANCELLED_BY_PILOT: {
    role: 'rider', category: 'ride', channel: CHANNELS.rideUpdates, kind: 'realtime', route: 'ride',
    title: () => 'Ride cancelled',
    body: (v) => s(v.note) || 'Your Captain cancelled the ride.',
  },
  RIDE_REMATCHING: {
    role: 'rider', category: 'ride', channel: CHANNELS.rideUpdates, kind: 'realtime', route: 'ride',
    title: () => 'Captain cancelled • Finding another Captain',
    body: () => "We're finding you another Captain right away. No fee.",
  },
  NO_PILOT_FOUND: {
    role: 'rider', category: 'ride', channel: CHANNELS.rideUpdates, kind: 'realtime', route: 'home',
    title: () => 'No Captains available right now',
    body: () => 'Please try again in a minute.',
  },
  PARCEL_PICKED_UP: {
    role: 'rider', category: 'ride', channel: CHANNELS.rideUpdates, kind: 'realtime', route: 'ride',
    title: () => 'Parcel picked up',
    body: (v) => (v.dropName ? `On its way to ${v.dropName}. Pickup OTP verified.` : 'Your parcel is on its way. Pickup OTP verified.'),
  },
  PARCEL_DELIVERED: {
    role: 'rider', category: 'ride', channel: CHANNELS.rideUpdates, kind: 'realtime', route: 'ride',
    title: () => 'Parcel delivered',
    body: () => 'Delivery confirmed with OTP. Thanks for using Prila.',
  },
  CHAT_MESSAGE: {
    role: 'rider', category: 'chat', channel: CHANNELS.chat, kind: 'realtime', route: 'ride_chat',
    title: (v) => (v.senderName ? `Message from ${v.senderName}` : 'Message from your Captain'),
    body: (v) => s(v.preview),
  },
  WALLET_CREDIT: {
    role: 'rider', category: 'offer', channel: CHANNELS.offers, kind: 'realtime', route: 'wallet',
    title: (v) => `₹${s(v.amount)} added to Prila Wallet`,
    body: (v) => s(v.note) || 'Use it on your next ride.',
  },
  PROMO_UNLOCKED: {
    role: 'rider', category: 'offer', channel: CHANNELS.offers, kind: 'realtime', route: 'wallet',
    title: (v) => s(v.title) || 'New offer unlocked',
    body: (v) => s(v.note) || 'Tap to see your offer.',
  },
  SOS_CONFIRMED: {
    role: 'rider', category: 'safety', channel: CHANNELS.safety, kind: 'realtime', route: 'ride',
    title: () => 'Emergency alert activated',
    body: () => 'Prila safety has been alerted. Stay where you are if it is safe to.',
  },
  // The answer itself is not in the push (lock screen); the app has no link to one ticket, so these open the inbox.
  SUPPORT_REPLY: {
    role: 'rider', category: 'account', channel: CHANNELS.offers, kind: 'realtime', route: 'notifications',
    title: () => 'Prila support replied',
    body: (v) => `We answered your request ${s(v.ticketCode)}. Open Help > My Conversations to read it.`,
  },
  SUPPORT_RESOLVED: {
    role: 'rider', category: 'account', channel: CHANNELS.offers, kind: 'realtime', route: 'notifications',
    title: () => 'Your request is resolved',
    body: (v) => `${s(v.ticketCode)} is closed. See Help > My Conversations.`,
  },
  // ── pilot
  RIDE_CANCELLED_BY_RIDER: {
    role: 'pilot', category: 'ride', channel: CHANNELS.pilotTrips, kind: 'realtime', route: 'home',
    title: () => 'Ride cancelled by rider',
    body: () => "You're back online for new requests.",
  },
  RIDE_ROUTE_UPDATED: {
    role: 'pilot', category: 'ride', channel: CHANNELS.pilotTrips, kind: 'realtime', route: 'ride',
    title: () => 'Rider updated pickup/drop location',
    body: (v) => s(v.note) || 'Open the trip to see the new route.',
  },
  CHAT_MESSAGE_PILOT: {
    role: 'pilot', category: 'chat', channel: CHANNELS.pilotChat, kind: 'realtime', route: 'ride_chat',
    title: () => 'Rider message',
    body: (v) => s(v.preview),
  },
  KYC_APPROVED: {
    role: 'pilot', category: 'kyc', channel: CHANNELS.pilotAccount, kind: 'realtime', route: 'home',
    title: () => 'Documents verified!',
    body: () => 'You can go online now.',
  },
  KYC_REJECTED: {
    role: 'pilot', category: 'kyc', channel: CHANNELS.pilotAccount, kind: 'realtime', route: 'kyc',
    title: () => 'Document needs attention',
    body: (v) => s(v.reason) || 'Open Documents to fix and resubmit.',
  },
  STUDENT_ID_APPROVED: {
    role: 'rider', category: 'account', channel: CHANNELS.offers, kind: 'realtime', route: 'student-verification',
    title: () => 'Student ID verified!',
    body: () => 'Student ID verified! Your student ride coupons are now unlocked for 1 year.',
  },
  STUDENT_ID_REJECTED: {
    role: 'rider', category: 'account', channel: CHANNELS.offers, kind: 'realtime', route: 'student-verification',
    title: () => 'Student ID not verified',
    body: (v) => `Student ID couldn't be verified — ${s(v.reason)}. Tap to re-upload clear photos.`,
  },
  PAYOUT_SETTLED: {
    role: 'pilot', category: 'earnings', channel: CHANNELS.pilotAccount, kind: 'realtime', route: 'earnings',
    title: (v) => `₹${s(v.amount)} credited to your earnings`,
    body: (v) => s(v.note) || 'Your payout has been settled.',
  },
  PROMO_REIMBURSED: {
    role: 'pilot', category: 'earnings', channel: CHANNELS.pilotAccount, kind: 'realtime', route: 'earnings',
    title: (v) => `₹${s(v.amount)} credited to your earnings`,
    body: (v) => s(v.note) || 'Promo discount reimbursed.',
  },
} satisfies Record<string, Template>;

export type EventCode = keyof typeof TEMPLATES;

export function renderEvent(code: EventCode, vars: Vars = {}) {
  const t: Template = TEMPLATES[code];
  return { title: t.title(vars), body: t.body(vars), category: t.category, channelId: t.channel, kind: t.kind, role: t.role, route: t.route };
}

const deepLinkFor = (role: Role, route: string | undefined, rideId?: string) => {
  const scheme = role === 'pilot' ? 'prilapilot' : 'prila';
  switch (route) {
    case 'ride':
      return rideId ? `${scheme}://ride/${rideId}` : `${scheme}://home`;
    case 'ride_rate':
      return rideId ? `${scheme}://ride/${rideId}/rate` : `${scheme}://home`;
    case 'ride_chat':
      return rideId ? `${scheme}://ride/${rideId}/chat` : `${scheme}://home`;
    case undefined:
      return `${scheme}://home`;
    default:
      return `${scheme}://${route}`;
  }
};

/**
 * Fire-and-forget event notification: inbox row + push. `rideId` is attached to `data` so the
 * apps can deep-link; every display field is inside `data` so background handlers never need the
 * network. Never throws.
 */
export async function notifyEvent(
  code: EventCode,
  userId: string,
  vars: Vars & { rideId?: string } = {},
): Promise<SendSummary | null> {
  try {
    const r = renderEvent(code, vars);
    const rideId = vars.rideId ? String(vars.rideId) : undefined;
    const data: Record<string, unknown> = {
      type: code,
      category: r.category,
      title: r.title,
      body: r.body,
      deepLink: deepLinkFor(r.role, r.route, rideId),
      ...(rideId ? { rideId } : {}),
      ...Object.fromEntries(Object.entries(vars).filter(([, v]) => v !== undefined && v !== null)),
    };
    await AppNotification.create({
      userId: new Types.ObjectId(userId),
      typ: r.role,
      category: r.category,
      type: code,
      title: r.title,
      body: r.body,
      data: stringifyData(data),
      isRead: false,
    } as never);
    const tokens = await tokensForUser(r.role, userId);
    return await sendToTokens(tokens, {
      kind: r.kind,
      title: r.title,
      body: r.body,
      channelId: r.channelId,
      data,
      // Cancelled / dismissed style events replace older updates for the same ride.
      collapseKey: undefined,
    });
  } catch (err) {
    getFcmLog()?.warn({ err, code }, 'notifyEvent failed');
    return null;
  }
}

/* ───────────────────────── live collapsible updates ───────────────────────── */

export async function pushRideLiveUpdate(
  riderId: string,
  rideId: string,
  type: 'RIDE_ETA_UPDATE' | 'RIDE_PROGRESS',
  data: Record<string, unknown>,
): Promise<void> {
  try {
    const tokens = await tokensForUser('rider', riderId);
    await sendToTokens(tokens, {
      kind: 'live',
      title: s(data.title) || 'Trip update',
      body: s(data.body),
      channelId: CHANNELS.liveTrip,
      collapseKey: `ride_live_${rideId}`,
      data: { type, rideId, ...data },
    });
  } catch {
    /* optional */
  }
}

/* ───────────────────────── pilot incoming request + dismiss ───────────────────────── */

export type IncomingRideInfo = {
  rideId: string;
  serviceType: string;
  farePaise: number;
  /** What the pilot earns after commission / platform fee (paise). */
  pilotNetPaise?: number;
  paymentMethod?: string;
  pickupName?: string;
  dropName?: string;
  pickupDistM?: number;
  tripDistM?: number;
  expiresAt: string;
};

const distText = (m?: number) =>
  m === undefined ? '' : m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`;

export function incomingRideData(info: IncomingRideInfo, pickupDistM?: number): Record<string, unknown> {
  const fare = Math.round(info.farePaise / 100);
  return {
    type: 'INCOMING_RIDE_REQUEST',
    rideId: info.rideId,
    serviceType: info.serviceType,
    fare,
    fareText: `₹${fare}`,
    ...(info.pilotNetPaise !== undefined ? { pilotNetPaise: info.pilotNetPaise } : {}),
    paymentMethod: info.paymentMethod ?? 'cash',
    pickupName: info.pickupName ?? '',
    dropName: info.dropName ?? '',
    pickupDistText: distText(pickupDistM ?? info.pickupDistM),
    tripDistText: distText(info.tripDistM),
    expiresAt: info.expiresAt,
    deepLink: 'prilapilot://home',
  };
}

/** Ride offer wake-up. Data-only (22 s TTL) so the pilot app's background handler can ring. */
export function pushIncomingRide(candidates: Array<{ pilotId: string; distanceM?: number }>, info: IncomingRideInfo): void {
  for (const c of candidates) {
    void (async () => {
      try {
        const tokens = await tokensForUser('pilot', c.pilotId);
        await sendToTokens(tokens, {
          kind: 'urgent_data',
          ttlMs: 22_000,
          title: 'New ride request',
          body: [info.pickupName, info.dropName].filter(Boolean).join(' \u2192 ') || 'Tap to view',
          data: incomingRideData(info, c.distanceM),
        });
      } catch {
        /* optional */
      }
    })();
  }
}

/** Silent push that stops the ringing on every other pilot's phone (accepted / cancelled / timed out). */
export function pushRideRequestDismiss(pilotIds: string[], rideId: string): void {
  for (const pilotId of pilotIds) {
    void (async () => {
      try {
        const tokens = await tokensForUser('pilot', pilotId);
        await sendToTokens(tokens, { kind: 'urgent_data', ttlMs: 15_000, data: { type: 'RIDE_REQUEST_DISMISS', rideId } });
      } catch {
        /* optional */
      }
    })();
  }
}

/** Rollout switch: data-only ride offers need the new pilot app (background handler). */
export function dataOnlyRideOffersEnabled(): boolean {
  return env().PUSH_DATA_ONLY_RIDE_OFFERS === 'true';
}

/* ───────────────────────── spam guardrails (broadcasts + automated nudges only) ─────────────────────────
 * Transactional pushes (ride lifecycle, OTP, SOS, KYC, ...) go through notifyEvent / pushIncomingRide and
 * NEVER touch anything below: no quiet hours, no caps, no send-log rows.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export const GUARDRAILS = {
  quietStartHourIst: 22, // 22:00 inclusive
  quietEndHourIst: 8, // 08:00 exclusive
  /** Max 1 broadcast/nudge per user per 24 h. */
  dailyCapMs: DAY_MS,
  /** Min gap between any two non-transactional pushes. Always <= dailyCapMs, so the daily cap already
   * enforces it; kept as its own constant so the rule survives if the cap is ever raised above 1/day. */
  minGapMs: 8 * HOUR_MS,
  /** Same automated rule never re-notifies the same user inside this window. */
  ruleCooldownMs: {
    RIDER_COMEBACK: 14 * DAY_MS,
    IDLE_PILOT: DAY_MS,
    /** Once-ever: the 24 h eligibility window outlasts a cron tick. Log rows live 60 days, longer than this. */
    WELCOME_24H_NO_RIDE: 30 * DAY_MS,
    ABANDONED_SEARCH_CHECK: DAY_MS,
  } as Record<string, number>,
  defaultRuleCooldownMs: DAY_MS,
} as const;

/** IST is a fixed UTC+05:30 (no DST), so plain offset math is exact. */
export function istHour(now: Date = new Date()): number {
  return new Date(now.getTime() + 330 * 60_000).getUTCHours();
}

export function isQuietHours(now: Date = new Date()): boolean {
  const h = istHour(now);
  return h >= GUARDRAILS.quietStartHourIst || h < GUARDRAILS.quietEndHourIst;
}

export function ruleCooldownMs(code: string): number {
  return GUARDRAILS.ruleCooldownMs[code] ?? GUARDRAILS.defaultRuleCooldownMs;
}

/**
 * Users who must NOT get a non-transactional push right now: inside the daily cap / min-gap window, or (when
 * `ruleKey` is given) inside that rule's cooldown. `userIds` omitted = every user (used by the cron to
 * pre-exclude, so its per-run limit is spent only on users who can actually be notified).
 */
export async function blockedUserIds(
  role: Role,
  opts: { userIds?: string[]; ruleKey?: string; now?: Date } = {},
): Promise<Set<string>> {
  const now = opts.now ?? new Date();
  const gapMs = Math.max(GUARDRAILS.dailyCapMs, GUARDRAILS.minGapMs);
  const blocked = new Set<string>();
  const chunks: Array<string[] | undefined> = opts.userIds
    ? Array.from({ length: Math.ceil(opts.userIds.length / 5000) }, (_, i) => opts.userIds!.slice(i * 5000, (i + 1) * 5000))
    : [undefined];
  for (const ids of chunks) {
    const idFilter = ids ? { userId: { $in: ids.map((id) => new Types.ObjectId(id)) } } : {};
    const capped = await NotificationSendLog.distinct('userId', {
      role,
      delivered: true,
      sentAt: { $gte: new Date(now.getTime() - gapMs) },
      ...idFilter,
    });
    capped.forEach((id) => blocked.add(String(id)));
    if (opts.ruleKey) {
      const cooling = await NotificationSendLog.distinct('userId', {
        role,
        ruleKey: opts.ruleKey,
        sentAt: { $gte: new Date(now.getTime() - ruleCooldownMs(opts.ruleKey)) },
        ...idFilter,
      });
      cooling.forEach((id) => blocked.add(String(id)));
    }
  }
  return blocked;
}

export async function recordSend(
  role: Role,
  userIds: string[],
  type: 'BROADCAST' | 'NUDGE',
  opts: { ruleKey?: string; delivered?: boolean } = {},
): Promise<void> {
  if (!userIds.length) return;
  const sentAt = new Date();
  for (let i = 0; i < userIds.length; i += 1000) {
    await NotificationSendLog.insertMany(
      userIds.slice(i, i + 1000).map((id) => ({
        userId: new Types.ObjectId(id),
        role,
        type,
        ruleKey: opts.ruleKey,
        delivered: opts.delivered ?? true,
        sentAt,
      })),
    ).catch(() => undefined); // logging must never break a send
  }
}

export type NudgeOutcome = 'sent' | 'quiet_hours' | 'blocked' | 'no_device' | 'fcm_disabled' | 'failed';

/**
 * One automated nudge to one user: quiet hours, daily cap / min gap, per-rule cooldown and the promo opt-in
 * flags (`notificationsEnabled` + `promoOptIn`) are all enforced here. Sends through `sendToTokens`, so the
 * promo channel is used and dead tokens are cleaned up. Never throws.
 */
export async function sendNudge(
  role: Role,
  userId: string,
  rule: { code: string; title: string; body: string; deepLink?: string | null },
  now: Date = new Date(),
): Promise<NudgeOutcome> {
  try {
    if (isQuietHours(now)) return 'quiet_hours';
    const blocked = await blockedUserIds(role, { userIds: [userId], ruleKey: rule.code, now });
    if (blocked.has(userId)) return 'blocked';
    const tokens = await tokensForUser(role, userId, { promo: true });
    if (!tokens.length) {
      await recordSend(role, [userId], 'NUDGE', { ruleKey: rule.code, delivered: false });
      return 'no_device';
    }
    const deepLink = rule.deepLink || `${role === 'pilot' ? 'prilapilot' : 'prila'}://home`;
    const summary = await sendToTokens(tokens, {
      kind: 'promo',
      title: rule.title,
      body: rule.body,
      channelId: role === 'pilot' ? CHANNELS.pilotAccount : CHANNELS.offers,
      data: { type: 'CAMPAIGN', category: 'offer', ruleKey: rule.code, title: rule.title, body: rule.body, deepLink },
    });
    if (summary.disabled) return 'fcm_disabled';
    if (summary.success === 0) return 'failed'; // not logged: dead tokens are already removed, anything else retries next run
    await AppNotification.create({
      userId: new Types.ObjectId(userId),
      typ: role,
      category: 'offer',
      type: 'CAMPAIGN',
      title: rule.title,
      body: rule.body,
      data: { deepLink },
      isRead: false,
    } as never);
    await recordSend(role, [userId], 'NUDGE', { ruleKey: rule.code });
    return 'sent';
  } catch (err) {
    getFcmLog()?.warn({ err, rule: rule.code }, 'sendNudge failed');
    return 'failed';
  }
}

/* ───────────────────────── admin broadcast ───────────────────────── */

const last10 = (phone: string) => phone.replace(/\D/g, '').slice(-10);
const phoneVariants = (phone: string) => {
  const p = last10(phone);
  return [p, `+91${p}`, `91${p}`];
};

type Audience = { role: Role; userIds: string[] };

export async function resolveAudience(audience: CampaignAudience, targetPhone?: string): Promise<Audience> {
  switch (audience) {
    case 'all_pilots': {
      const ids = await Pilot.find({ status: 'active' }).distinct('_id');
      return { role: 'pilot', userIds: ids.map(String) };
    }
    case 'all_customers': {
      const ids = await Rider.find({ status: 'active' }).distinct('_id');
      return { role: 'rider', userIds: ids.map(String) };
    }
    case 'new_customers_0_rides': {
      const withRides = await Ride.distinct('riderId');
      const ids = await Rider.find({ status: 'active', _id: { $nin: withRides } }).distinct('_id');
      return { role: 'rider', userIds: ids.map(String) };
    }
    case 'inactive_customers_7d': {
      const cutoff = new Date(Date.now() - 7 * 86_400_000);
      const recent = await Ride.distinct('riderId', { createdAt: { $gte: cutoff } });
      const everRode = await Ride.distinct('riderId');
      const recentRiders = new Set(recent.map(String));
      const inactive = everRode.filter((id) => !recentRiders.has(String(id)));
      const ids = await Rider.find({ status: 'active', _id: { $in: inactive } }).distinct('_id');
      return { role: 'rider', userIds: ids.map(String) };
    }
    case 'single_phone': {
      if (!targetPhone) return { role: 'rider', userIds: [] };
      const variants = phoneVariants(targetPhone);
      const rider = await Rider.findOne({ phone: { $in: variants } }).select('_id').lean();
      if (rider) return { role: 'rider', userIds: [String(rider._id)] };
      const pilot = await Pilot.findOne({ phone: { $in: variants } }).select('_id').lean();
      if (pilot) return { role: 'pilot', userIds: [String(pilot._id)] };
      return { role: 'rider', userIds: [] };
    }
  }
}

/** Promo tokens per user: opted-in devices from `device_tokens` + legacy embedded devices. */
export async function promoTokensByUser(aud: Audience): Promise<Map<string, string[]>> {
  const ids = aud.userIds.map((id) => new Types.ObjectId(id));
  const byUser = new Map<string, Set<string>>();
  const add = (userId: string, token: string) => {
    if (!byUser.has(userId)) byUser.set(userId, new Set());
    byUser.get(userId)!.add(token);
  };
  const rows = await DeviceToken.find({
    userId: { $in: ids },
    role: tokenRole(aud.role),
    notificationsEnabled: true,
    promoOptIn: true,
  })
    .select('token userId')
    .lean();
  // Users with ANY device_tokens row (even opted out / disabled) are never re-added from legacy lists.
  const known = await DeviceToken.distinct('userId', { userId: { $in: ids }, role: tokenRole(aud.role) });
  const covered = new Set(known.map((id) => String(id)));
  rows.forEach((r) => add(String(r.userId), r.token));
  // Legacy users that never re-registered after device_tokens shipped.
  const legacyIds = ids.filter((id) => !covered.has(String(id)));
  for (let i = 0; i < legacyIds.length; i += 2000) {
    const chunk = legacyIds.slice(i, i + 2000);
    const users =
      aud.role === 'pilot'
        ? await Pilot.find({ _id: { $in: chunk } }).select('devices').lean()
        : await Rider.find({ _id: { $in: chunk } }).select('devices').lean();
    for (const u of users)
      for (const d of (u.devices ?? []) as Array<{ pushToken?: string }>) if (d.pushToken) add(String(u._id), d.pushToken);
  }
  return new Map([...byUser].map(([id, set]) => [id, [...set]]));
}

/** Promo tokens for an audience (flat, de-duplicated). */
export async function promoTokensFor(aud: Audience): Promise<string[]> {
  return [...new Set([...(await promoTokensByUser(aud)).values()].flat())];
}

/**
 * Bulk audiences honour the send log (daily cap / min gap). `single_phone` is a deliberate 1:1 message
 * (support or a test to your own phone), so it is exempt from the cap and from quiet hours.
 */
const isGuarded = (audience: CampaignAudience) => audience !== 'single_phone';

async function eligibleAudience(audience: CampaignAudience, targetPhone?: string, area?: AreaFilter | null) {
  const resolved = await resolveAudience(audience, targetPhone);
  // Area narrows bulk audiences only (single_phone is one named person; the API rejects the combination).
  const inArea = isGuarded(audience) ? await applyAreaFilter(resolved.role, resolved.userIds, area) : resolved.userIds;
  const blocked = isGuarded(audience) ? await blockedUserIds(resolved.role, { userIds: inArea }) : new Set<string>();
  return {
    aud: { role: resolved.role, userIds: inArea.filter((id) => !blocked.has(id)) },
    capped: blocked.size,
    inArea: inArea.length,
  };
}

/** Exact numbers the admin sees before sending or scheduling (same filters the real send uses). */
export async function audiencePreview(audience: CampaignAudience, targetPhone?: string, area?: AreaFilter | null) {
  const { aud, capped, inArea } = await eligibleAudience(audience, targetPhone, area);
  const tokens = await promoTokensFor(aud);
  return {
    users: aud.userIds.length,
    devices: tokens.length,
    cappedUsers: capped,
    matchedUsers: inArea, // in the audience + area, before the daily cap
    quietHours: isGuarded(audience) && isQuietHours(),
  };
}

export type CampaignInput = {
  audience: CampaignAudience;
  targetPhone?: string;
  title: string;
  body: string;
  imageUrl?: string;
  deepLinkRoute: 'home' | 'wallet' | 'offers' | 'earnings';
  saveToInbox: boolean;
  areaFilter?: AreaFilter;
};

type CampaignRow = {
  audience: CampaignAudience;
  targetPhone?: string | null;
  title: string;
  body: string;
  imageUrl?: string | null;
  deepLinkRoute?: string | null;
  saveToInbox?: boolean | null;
  areaFilter?: { cityId?: unknown; centerLat?: number | null; centerLng?: number | null; radiusKm?: number | null } | null;
};

const areaFromRow = (a: CampaignRow['areaFilter']): AreaFilter | undefined => {
  if (!a) return undefined;
  const out: AreaFilter = {};
  if (a.cityId) out.cityId = String(a.cityId);
  if (typeof a.centerLat === 'number') out.centerLat = a.centerLat;
  if (typeof a.centerLng === 'number') out.centerLng = a.centerLng;
  if (typeof a.radiusKm === 'number') out.radiusKm = a.radiusKm;
  return hasArea(out) ? out : undefined;
};

/** Resolve → guard → push → inbox → send log. Pure delivery: it does not touch the campaign row. */
async function deliverCampaign(c: CampaignRow) {
  const { aud, capped } = await eligibleAudience(c.audience, c.targetPhone ?? undefined, areaFromRow(c.areaFilter));
  const byUser = await promoTokensByUser(aud);
  const tokens = [...new Set([...byUser.values()].flat())];
  const scheme = aud.role === 'pilot' ? 'prilapilot' : 'prila';
  const deepLink = `${scheme}://${c.deepLinkRoute ?? 'home'}`;
  const imageUrl = c.imageUrl ?? undefined;
  const summary = await sendToTokens(tokens, {
    kind: 'promo',
    title: c.title,
    body: c.body,
    imageUrl: imageUrl ?? null,
    channelId: aud.role === 'pilot' ? CHANNELS.pilotAccount : CHANNELS.offers,
    data: { type: 'CAMPAIGN', category: 'offer', title: c.title, body: c.body, deepLink, ...(imageUrl ? { imageUrl } : {}) },
  });
  if (isGuarded(c.audience) && summary.success > 0) {
    await recordSend(aud.role, [...byUser.keys()], 'BROADCAST');
  }
  if (c.saveToInbox !== false && aud.userIds.length) {
    const docs = aud.userIds.map((id) => ({
      userId: new Types.ObjectId(id),
      typ: aud.role,
      category: 'offer',
      type: 'CAMPAIGN',
      title: c.title,
      body: c.body,
      imageUrl,
      data: { deepLink },
      isRead: false,
    }));
    for (let i = 0; i < docs.length; i += 1000) {
      await AppNotification.insertMany(docs.slice(i, i + 1000) as never[]).catch(() => undefined);
    }
  }
  return {
    users: aud.userIds.length,
    totalTargeted: summary.targeted,
    successCount: summary.success,
    failureCount: summary.failure,
    fcmDisabled: Boolean(summary.disabled),
    cappedUsers: capped,
  };
}

/** Runs a campaign row that is already `sending`; records the outcome (`sent` / `failed`) on it. */
export async function dispatchCampaign(id: string) {
  const row = await NotificationCampaign.findById(id).lean();
  if (!row) throw new AppError('NOT_FOUND', 'Campaign not found', 404);
  try {
    const result = await deliverCampaign(row as unknown as CampaignRow);
    await NotificationCampaign.updateOne(
      { _id: id },
      {
        $set: {
          status: 'sent',
          sentAt: new Date(),
          totalTargeted: result.totalTargeted,
          successCount: result.successCount,
          failureCount: result.failureCount,
        },
      },
    );
    return { id, status: 'sent' as const, ...result };
  } catch (err) {
    await NotificationCampaign.updateOne(
      { _id: id },
      { $set: { status: 'failed', failureReason: String((err as Error)?.message ?? err).slice(0, 300) } },
    ).catch(() => undefined);
    throw err;
  }
}

const campaignFields = (adminId: string, input: CampaignInput) => ({
  adminId,
  audience: input.audience,
  targetPhone: input.targetPhone,
  title: input.title,
  body: input.body,
  imageUrl: input.imageUrl,
  deepLinkRoute: input.deepLinkRoute,
  saveToInbox: input.saveToInbox,
  areaFilter: hasArea(input.areaFilter) ? input.areaFilter : undefined,
});

/** Send now. Bulk audiences are refused during quiet hours (nothing is created). */
export async function broadcastCampaign(adminId: string, input: CampaignInput) {
  if (isGuarded(input.audience) && isQuietHours()) {
    throw new AppError(
      'QUIET_HOURS',
      'Broadcasts are blocked between 10 PM and 8 AM IST. Send after 8 AM IST, or schedule it.',
      409,
    );
  }
  const row = await NotificationCampaign.create({ ...campaignFields(adminId, input), status: 'sending', startedAt: new Date() });
  return dispatchCampaign(String(row._id));
}

/**
 * Save a campaign to go out later. A bulk campaign whose time falls in quiet hours is accepted and simply
 * HELD by the dispatcher until quiet hours end (08:00 IST); `heldForQuietHours` tells the admin that.
 */
export async function scheduleCampaign(adminId: string, input: CampaignInput & { scheduledAt: Date }) {
  const row = await NotificationCampaign.create({ ...campaignFields(adminId, input), status: 'scheduled', scheduledAt: input.scheduledAt });
  return {
    id: String(row._id),
    status: 'scheduled' as const,
    scheduledAt: input.scheduledAt.toISOString(),
    heldForQuietHours: isGuarded(input.audience) && isQuietHours(input.scheduledAt),
  };
}

/** Cancel a campaign that has not started. Anything already sending / sent / cancelled is a 409. */
export async function cancelCampaign(id: string) {
  const notFound = () => new AppError('NOT_FOUND', 'Campaign not found', 404);
  if (!Types.ObjectId.isValid(id)) throw notFound();
  const row = await NotificationCampaign.findOneAndUpdate(
    { _id: id, status: 'scheduled' },
    { $set: { status: 'cancelled' } },
    { new: true },
  ).lean();
  if (row) return { id, status: 'cancelled' as const };
  const existing = await NotificationCampaign.findById(id).select('status').lean();
  if (!existing) throw notFound();
  throw new AppError('CAMPAIGN_NOT_CANCELLABLE', `This campaign is already ${existing.status ?? 'sent'}`, 409);
}

/**
 * Cron body. Due = scheduled and scheduledAt <= now. Each row is CLAIMED with a conditional update
 * (`scheduled` -> `sending`), so two overlapping runs, or two server instances, can never send it twice.
 * A bulk row inside quiet hours is left `scheduled` and goes out on the first tick after 08:00 IST.
 * A row that crashes mid-send stays `sending` (never re-sent automatically: a duplicate blast is worse).
 */
export async function dispatchDueCampaigns(now: Date = new Date()) {
  const due = await NotificationCampaign.find({ status: 'scheduled', scheduledAt: { $lte: now } })
    .sort({ scheduledAt: 1 })
    .limit(20)
    .select('_id audience')
    .lean();
  const quiet = isQuietHours(now);
  let dispatched = 0;
  let held = 0;
  for (const c of due) {
    if (quiet && isGuarded(c.audience as CampaignAudience)) {
      held++;
      continue;
    }
    const claimed = await NotificationCampaign.findOneAndUpdate(
      { _id: c._id, status: 'scheduled' },
      { $set: { status: 'sending', startedAt: now } },
    ).lean();
    if (!claimed) continue; // someone else got it
    try {
      await dispatchCampaign(String(c._id));
      dispatched++;
    } catch (err) {
      getFcmLog()?.warn({ err, campaignId: String(c._id) }, 'scheduled campaign failed');
    }
  }
  return { due: due.length, dispatched, held };
}
