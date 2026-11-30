import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { City } from '../app/model.js';
import { TopicPushLog } from './model.js';
import { sendPush } from './service.js';
import { CHANNELS, istHour } from './notificationService.js';

/**
 * City topic pushes. ONE place builds topic names (`buildCityTopic`), used by the bootstrap config the
 * apps subscribe with AND by the admin send route, so the two can never drift apart.
 */

export type TopicApp = 'customer' | 'pilot';
export type TopicAudience = TopicApp | 'both';

/** `city_<slug>_<app>`, lowercase, only characters FCM allows in a topic name. */
export function buildCityTopic(citySlug: string, app: TopicApp): string {
  const slug = citySlug.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return `city_${slug}_${app}`;
}

/** Deep links the admin can pick. `uri` is what the app receives; both apps already route these. */
export const DEEP_LINKS: Record<TopicApp, Array<{ key: string; label: string; uri: string | null }>> = {
  customer: [
    { key: '', label: 'None (Open Home)', uri: null },
    { key: 'offers', label: 'Offers', uri: 'prila://offers' },
    { key: 'student-verification', label: 'Student Verification', uri: 'prila://student-verification' },
    { key: 'notifications', label: 'Notifications', uri: 'prila://notifications' },
  ],
  pilot: [
    { key: '', label: 'None (Open Home)', uri: null },
    { key: 'kyc', label: 'KYC Status', uri: 'prilapilot://kyc' },
    { key: 'earnings', label: 'Earnings', uri: 'prilapilot://earnings' },
  ],
};

/** Topic pushes pause at night. Stricter than the automated-nudge window (22:00), as requested for admin sends. */
export const TOPIC_QUIET_START_IST = 21;
export const TOPIC_QUIET_END_IST = 8;

export function isTopicQuietHours(now: Date = new Date()): boolean {
  const h = istHour(now);
  return h >= TOPIC_QUIET_START_IST || h < TOPIC_QUIET_END_IST;
}

export const QUIET_HOURS_MESSAGE = 'Quiet hours active (9 PM – 8 AM IST). Enable urgent override to send now.';

export type TopicOption = { citySlug: string; cityName: string; app: TopicApp; topic: string };

/** Everything the admin may target: every enabled city x each app. */
export async function listTopicOptions(): Promise<TopicOption[]> {
  const cities = await City.find({ enabled: true }).sort({ name: 1 }).select('name slug').lean();
  return cities.flatMap((c) =>
    (['customer', 'pilot'] as const).map((app) => ({
      citySlug: c.slug,
      cityName: c.name,
      app,
      topic: buildCityTopic(c.slug, app),
    })),
  );
}

export async function topicsPayload() {
  return { topics: await listTopicOptions(), deepLinks: DEEP_LINKS, quiet: { startHourIst: TOPIC_QUIET_START_IST, endHourIst: TOPIC_QUIET_END_IST, active: isTopicQuietHours() } };
}

export const topicPushSchema = z
  .object({
    citySlug: z.string().trim().min(1).max(60).optional(),
    audience: z.enum(['customer', 'pilot', 'both']).optional(),
    /** Alternative to citySlug + audience: an exact topic from the allow-list. */
    topic: z.string().trim().min(1).max(120).optional(),
    title: z.string().trim().min(1).max(120),
    body: z.string().trim().min(1).max(500),
    /** A key from DEEP_LINKS ('' / omitted = open Home). Raw routes are never accepted. */
    deepLink: z.string().trim().max(40).optional(),
    urgentOverride: z.boolean().optional(),
  })
  .refine((v) => (v.citySlug && v.audience) || v.topic, { message: 'Pick a city and audience (or an exact topic)' });

export type TopicPushInput = z.infer<typeof topicPushSchema>;

export async function sendTopicPush(adminId: string, input: TopicPushInput, now: Date = new Date()) {
  if (isTopicQuietHours(now) && input.urgentOverride !== true) {
    throw new AppError('QUIET_HOURS', QUIET_HOURS_MESSAGE, 400);
  }

  // Resolve targets ONLY from the active-city allow-list; nothing the client types reaches Firebase as-is.
  const allowed = await listTopicOptions();
  let targets: TopicOption[];
  if (input.citySlug && input.audience) {
    const slug = input.citySlug.toLowerCase();
    const apps: TopicApp[] = input.audience === 'both' ? ['customer', 'pilot'] : [input.audience];
    targets = apps.map((app) => allowed.find((o) => o.citySlug.toLowerCase() === slug && o.app === app)!).filter(Boolean);
    if (targets.length !== apps.length) throw new AppError('VALIDATION_ERROR', 'Unknown or inactive city', 400);
  } else {
    const hit = allowed.find((o) => o.topic === input.topic);
    if (!hit) throw new AppError('VALIDATION_ERROR', 'Unknown topic. Pick a city and audience from the list.', 400);
    targets = [hit];
  }

  // Deep link: a known key for EVERY targeted app, mapped to that app's URI scheme.
  const linkKey = input.deepLink ?? '';
  const uriFor = (app: TopicApp): string | null => {
    const hit = DEEP_LINKS[app].find((d) => d.key === linkKey);
    if (!hit) throw new AppError('VALIDATION_ERROR', `"${linkKey}" is not a supported link for ${app}s`, 400);
    return hit.uri;
  };
  const prepared = targets.map((t) => ({ t, uri: uriFor(t.app) }));

  const results = await Promise.all(
    prepared.map(async ({ t, uri }) => {
      try {
        const r = await sendPush({
          topic: t.topic,
          title: input.title,
          body: input.body,
          channelId: t.app === 'pilot' ? CHANNELS.pilotAccount : CHANNELS.offers,
          data: {
            type: 'ADMIN_ANNOUNCEMENT',
            title: input.title,
            body: input.body,
            ...(uri ? { deepLink: uri } : {}),
          },
        });
        return { topic: t.topic, app: t.app, ok: r.ok, messageId: r.id ?? null, reason: r.reason ?? null };
      } catch (err) {
        return { topic: t.topic, app: t.app, ok: false, messageId: null, reason: err instanceof Error ? err.message : 'send_failed' };
      }
    }),
  );

  await TopicPushLog.create({
    adminId,
    citySlug: targets[0]!.citySlug,
    audience: input.audience ?? targets[0]!.app,
    topics: targets.map((t) => t.topic),
    title: input.title,
    body: input.body,
    deepLink: linkKey || null,
    urgentOverride: input.urgentOverride === true,
    results,
  });

  return { ok: results.every((r) => r.ok), results };
}

export async function topicHistory(limit = 20) {
  const rows = await TopicPushLog.find().sort({ createdAt: -1, _id: -1 }).limit(Math.min(limit, 20)).lean();
  return rows.map((r) => ({
    id: String(r._id),
    adminId: r.adminId,
    citySlug: r.citySlug,
    audience: r.audience,
    topics: r.topics,
    title: r.title,
    body: r.body,
    deepLink: r.deepLink ?? null,
    urgentOverride: r.urgentOverride,
    firebaseMessageIds: (r.results ?? []).map((x) => x.messageId).filter(Boolean),
    ok: (r.results ?? []).every((x) => x.ok),
    reason: (r.results ?? []).find((x) => !x.ok)?.reason ?? null,
    createdAt: r.createdAt,
  }));
}
