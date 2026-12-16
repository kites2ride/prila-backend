import { Types } from 'mongoose';
import { Pilot, Rider } from '../auth/model.js';
import { AppError } from '../../lib/errors.js';
import { checkSharedDevice } from '../fraud/service.js';
import { DeviceToken } from './model.js';
import { sendToTokens, tokensForUser } from './notificationService.js';
import { sendPush } from './service.js';

type AppTyp = 'access' | 'pilot';

export type DeviceTokenOpts = { appVersion?: string; notificationsEnabled?: boolean; deviceId?: string };

/**
 * Registers a token in `device_tokens` (source of truth) and in the legacy embedded `devices[]`.
 * One physical token belongs to one user: signing in as someone else on the same phone moves it.
 */
export async function registerPushToken(
  typ: AppTyp,
  userId: string,
  pushToken: string,
  platform: 'android' | 'ios' | 'web',
  opts: DeviceTokenOpts = {},
) {
  const res = await registerEmbeddedPushToken(typ, userId, pushToken, platform);
  await DeviceToken.findOneAndUpdate(
    { token: pushToken },
    {
      $set: {
        userId: new Types.ObjectId(userId),
        role: typ === 'pilot' ? 'pilot' : 'customer',
        platform,
        lastSeenAt: new Date(),
        ...(opts.appVersion ? { appVersion: opts.appVersion } : {}),
        ...(opts.deviceId ? { deviceId: opts.deviceId } : {}),
        notificationsEnabled: opts.notificationsEnabled ?? true,
      },
      $setOnInsert: { promoOptIn: true },
    },
    { upsert: true },
  );
  // Same phone, different account: drop the token from every other user's legacy list.
  await Promise.all([
    Rider.updateMany({ _id: { $ne: userId }, 'devices.pushToken': pushToken }, { $pull: { devices: { pushToken } } }),
    Pilot.updateMany({ _id: { $ne: userId }, 'devices.pushToken': pushToken }, { $pull: { devices: { pushToken } } }),
  ]);
  if (opts.deviceId) {
    await checkSharedDevice(typ === 'pilot' ? 'pilot' : 'customer', userId, opts.deviceId);
  }
  return res;
}

async function registerEmbeddedPushToken(
  typ: AppTyp,
  userId: string,
  pushToken: string,
  platform: 'android' | 'ios' | 'web',
) {
  if (typ === 'pilot') {
    const user = await Pilot.findById(userId);
    if (!user) throw new AppError('NOT_FOUND', 'User not found', 404);
    const devices = (user.devices ?? []) as Array<{
      platform: string;
      pushToken?: string;
      lastActiveAt?: Date;
    }>;
    const next = devices.filter((d) => d.pushToken !== pushToken);
    next.push({ platform, pushToken, lastActiveAt: new Date() });
    user.devices = next.slice(-5) as never;
    user.notificationPermission = 'granted';
    await user.save();
    return { ok: true, devices: user.devices.length };
  }
  const user = await Rider.findById(userId);
  if (!user) throw new AppError('NOT_FOUND', 'User not found', 404);
  const devices = (user.devices ?? []) as Array<{
    platform: string;
    pushToken?: string;
    lastActiveAt?: Date;
  }>;
  const next = devices.filter((d) => d.pushToken !== pushToken);
  next.push({ platform, pushToken, lastActiveAt: new Date() });
  user.devices = next.slice(-5) as never;
  user.notificationPermission = 'granted';
  await user.save();
  return { ok: true, devices: user.devices.length };
}

export async function unregisterPushToken(typ: AppTyp, userId: string, pushToken: string) {
  await DeviceToken.deleteOne({ token: pushToken, userId: new Types.ObjectId(userId) });
  if (typ === 'pilot') {
    await Pilot.updateOne({ _id: userId }, { $pull: { devices: { pushToken } } });
  } else {
    await Rider.updateOne({ _id: userId }, { $pull: { devices: { pushToken } } });
  }
  return { ok: true };
}

export async function updatePermissions(
  typ: AppTyp,
  userId: string,
  body: { locationPermission?: string; notificationPermission?: string },
) {
  const $set: Record<string, string> = {};
  if (body.locationPermission) $set.locationPermission = body.locationPermission;
  if (body.notificationPermission) $set.notificationPermission = body.notificationPermission;
  if (!Object.keys($set).length) return { ok: true };
  if (typ === 'pilot') {
    await Pilot.updateOne({ _id: userId }, { $set });
  } else {
    await Rider.updateOne({ _id: userId }, { $set });
  }
  return { ok: true, ...$set };
}

export async function getUserPushTokens(typ: 'rider' | 'pilot', userId: string): Promise<string[]> {
  return tokensForUser(typ, userId); // device_tokens first, legacy embedded devices as fallback
}

export async function pushToUser(
  typ: 'rider' | 'pilot',
  userId: string,
  title: string,
  body: string,
  data?: Record<string, string>,
  sound?: Parameters<typeof sendPush>[0]['sound'],
) {
  const tokens = await getUserPushTokens(typ, userId);
  const results = [];
  for (const token of tokens) {
    try {
      results.push(await sendPush({ token, title, body, data, sound }));
    } catch (err) {
      results.push({ ok: false, reason: String(err) });
    }
  }
  return { sent: results.filter((r) => r.ok).length, attempted: results.length, results };
}

/** Matches the Android channel + bundled sound file in the pilot app. */
export const RIDE_REQUEST_SOUND = {
  androidChannelId: 'ride_requests_v2',
  androidSound: 'ride_request',
  iosSound: 'ride_request.wav',
} as const;

/**
 * Wake a pilot (app closed / backgrounded) with the ride-request chime. Fire and forget.
 * Goes through `sendToTokens`: opt-in check, the pilot app's chime channel, a 30 s TTL (an offer older than
 * its accept window is worthless), and automatic cleanup of dead tokens.
 */
export function pushRideOffer(pilotIds: string[], rideId: string): void {
  for (const pilotId of pilotIds) {
    void (async () => {
      try {
        const tokens = await tokensForUser('pilot', pilotId);
        await sendToTokens(tokens, {
          kind: 'realtime',
          title: 'New ride request',
          body: 'Tap to view and accept',
          channelId: RIDE_REQUEST_SOUND.androidChannelId,
          sound: { android: RIDE_REQUEST_SOUND.androidSound, ios: RIDE_REQUEST_SOUND.iosSound },
          ttlMs: 30_000,
          data: { type: 'ride_offer', rideId },
        });
      } catch {
        /* push optional */
      }
    })();
  }
}

export async function permissionStats() {
  const [riders, pilots] = await Promise.all([
    Rider.aggregate([
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          locAlways: { $sum: { $cond: [{ $eq: ['$locationPermission', 'always'] }, 1, 0] } },
          locWhile: { $sum: { $cond: [{ $eq: ['$locationPermission', 'whileInUse'] }, 1, 0] } },
          locDenied: { $sum: { $cond: [{ $eq: ['$locationPermission', 'denied'] }, 1, 0] } },
          notifGranted: { $sum: { $cond: [{ $eq: ['$notificationPermission', 'granted'] }, 1, 0] } },
          notifDenied: { $sum: { $cond: [{ $eq: ['$notificationPermission', 'denied'] }, 1, 0] } },
        },
      },
    ]),
    Pilot.aggregate([
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          locAlways: { $sum: { $cond: [{ $eq: ['$locationPermission', 'always'] }, 1, 0] } },
          locWhile: { $sum: { $cond: [{ $eq: ['$locationPermission', 'whileInUse'] }, 1, 0] } },
          locDenied: { $sum: { $cond: [{ $eq: ['$locationPermission', 'denied'] }, 1, 0] } },
          notifGranted: { $sum: { $cond: [{ $eq: ['$notificationPermission', 'granted'] }, 1, 0] } },
          notifDenied: { $sum: { $cond: [{ $eq: ['$notificationPermission', 'denied'] }, 1, 0] } },
        },
      },
    ]),
  ]);
  return {
    riders: riders[0] ?? { total: 0 },
    pilots: pilots[0] ?? { total: 0 },
  };
}
