import type { FastifyInstance } from 'fastify';
import { ok } from '../../lib/envelope.js';
import { authenticateAdmin, authenticateAppUser } from '../../plugins/auth.js';
import { z } from 'zod';
import {
  adminPushSchema,
  audienceCountSchema,
  broadcastSchema,
  notificationTokenSchema,
  permissionsSchema,
  preferencesSchema,
  pushTokenSchema,
} from './schemas.js';
import { DeviceToken, NotificationCampaign } from './model.js';
import {
  CHANNELS,
  audiencePreview,
  broadcastCampaign,
  cancelCampaign,
  scheduleCampaign,
  sendToTokens,
  tokensForUser,
} from './notificationService.js';
import { AdminAuditLog } from '../app/model.js';
import { Types } from 'mongoose';
import * as devices from './devices.js';
import * as inbox from './inbox.js';
import { topicHistory, topicPushSchema, topicsPayload, sendTopicPush } from './topics.js';

const pageSchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(50).default(20),
});

export async function pushRoutes(app: FastifyInstance) {
  app.post('/devices/push-token', { preHandler: authenticateAppUser }, async (req, reply) => {
    const body = pushTokenSchema.parse(req.body);
    const typ = req.user.typ === 'pilot' ? 'pilot' : 'access';
    const data = await devices.registerPushToken(typ, req.user.sub, body.pushToken, body.platform, {
      deviceId: body.deviceId,
    });
    return reply.send(ok(data));
  });

  app.delete('/devices/push-token', { preHandler: authenticateAppUser }, async (req, reply) => {
    const body = pushTokenSchema.pick({ pushToken: true }).parse(req.body);
    const typ = req.user.typ === 'pilot' ? 'pilot' : 'access';
    const data = await devices.unregisterPushToken(typ, req.user.sub, body.pushToken);
    return reply.send(ok(data));
  });

  app.post('/devices/permissions', { preHandler: authenticateAppUser }, async (req, reply) => {
    const body = permissionsSchema.parse(req.body);
    const typ = req.user.typ === 'pilot' ? 'pilot' : 'access';
    const data = await devices.updatePermissions(typ, req.user.sub, body);
    return reply.send(ok(data));
  });

  app.get('/notifications', { preHandler: authenticateAppUser }, async (req, reply) => {
    const q = pageSchema
      .extend({ category: z.enum(['ride', 'chat', 'offer', 'earnings', 'kyc', 'safety', 'account']).optional() })
      .parse(req.query);
    const data = await inbox.listInbox(req.user.sub, q.page, q.limit, q.category);
    return reply.send(ok(data));
  });

  const roleOf = (typ: string) => (typ === 'pilot' ? ('pilot' as const) : ('customer' as const));

  app.post('/notifications/token', { preHandler: authenticateAppUser }, async (req, reply) => {
    const body = notificationTokenSchema.parse(req.body);
    const typ = req.user.typ === 'pilot' ? 'pilot' : 'access';
    const data = await devices.registerPushToken(typ, req.user.sub, body.token, body.platform, {
      appVersion: body.appVersion,
      notificationsEnabled: body.notificationsEnabled,
      deviceId: body.deviceId,
    });
    await devices.updatePermissions(typ, req.user.sub, {
      notificationPermission: body.notificationsEnabled ? 'granted' : 'denied',
    });
    return reply.send(ok(data));
  });

  app.delete('/notifications/token', { preHandler: authenticateAppUser }, async (req, reply) => {
    const body = notificationTokenSchema.pick({ token: true }).parse(req.body);
    const typ = req.user.typ === 'pilot' ? 'pilot' : 'access';
    return reply.send(ok(await devices.unregisterPushToken(typ, req.user.sub, body.token)));
  });

  app.patch('/notifications/preferences', { preHandler: authenticateAppUser }, async (req, reply) => {
    const body = preferencesSchema.parse(req.body);
    await DeviceToken.updateMany(
      { userId: new Types.ObjectId(req.user.sub), role: roleOf(req.user.typ) },
      { $set: { promoOptIn: body.promoOptIn } },
    );
    return reply.send(ok({ promoOptIn: body.promoOptIn }));
  });

  app.patch('/notifications/read-all', { preHandler: authenticateAppUser }, async (req, reply) => {
    return reply.send(ok(await inbox.markAllRead(req.user.sub)));
  });

  app.patch('/notifications/:id/read', { preHandler: authenticateAppUser }, async (req, reply) => {
    const id = z.string().regex(/^[a-f0-9]{24}$/i).parse((req.params as { id: string }).id);
    return reply.send(ok(await inbox.markRead(req.user.sub, id)));
  });

  /* admin broadcast studio */
  app.post('/admin/notifications/audience-count', { preHandler: authenticateAdmin }, async (req, reply) => {
    const body = audienceCountSchema.parse(req.body);
    return reply.send(ok(await audiencePreview(body.audience, body.targetPhone, body.areaFilter)));
  });

  app.post('/admin/notifications/broadcast', { preHandler: authenticateAdmin }, async (req, reply) => {
    const { scheduledAt, ...body } = broadcastSchema.parse(req.body);
    const data = scheduledAt
      ? await scheduleCampaign(req.user.sub, { ...body, scheduledAt })
      : await broadcastCampaign(req.user.sub, body);
    await AdminAuditLog.create({
      actor: req.user.sub,
      action: scheduledAt ? 'notification.schedule' : 'notification.broadcast',
      meta: {
        audience: body.audience,
        title: body.title,
        area: body.areaFilter ?? null,
        ...(scheduledAt ? { scheduledAt: scheduledAt.toISOString() } : { targeted: 'totalTargeted' in data ? data.totalTargeted : 0 }),
      },
    });
    return reply.send(ok(data));
  });

  app.patch('/admin/notifications/campaigns/:id/cancel', { preHandler: authenticateAdmin }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const data = await cancelCampaign(id);
    await AdminAuditLog.create({ actor: req.user.sub, action: 'notification.cancel', meta: { campaignId: id } });
    return reply.send(ok(data));
  });

  app.get('/admin/notifications/campaigns', { preHandler: authenticateAdmin }, async (req, reply) => {
    const q = pageSchema.parse(req.query);
    const [rows, total] = await Promise.all([
      NotificationCampaign.find().sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
      NotificationCampaign.countDocuments(),
    ]);
    return reply.send(
      ok({
        items: rows.map((c) => ({
          id: String(c._id),
          audience: c.audience,
          targetPhone: c.targetPhone ?? null,
          title: c.title,
          body: c.body,
          imageUrl: c.imageUrl ?? null,
          deepLinkRoute: c.deepLinkRoute,
          status: c.status ?? 'sent',
          scheduledAt: c.scheduledAt ?? null,
          sentAt: c.sentAt ?? null,
          failureReason: c.failureReason ?? null,
          areaFilter: c.areaFilter
            ? {
                cityId: c.areaFilter.cityId ? String(c.areaFilter.cityId) : null,
                centerLat: c.areaFilter.centerLat ?? null,
                centerLng: c.areaFilter.centerLng ?? null,
                radiusKm: c.areaFilter.radiusKm ?? null,
              }
            : null,
          totalTargeted: c.totalTargeted,
          successCount: c.successCount,
          failureCount: c.failureCount,
          createdAt: c.createdAt,
        })),
        page: q.page,
        limit: q.limit,
        total,
      }),
    );
  });

  app.post('/notifications/:id/read', { preHandler: authenticateAppUser }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const data = await inbox.markRead(req.user.sub, id);
    return reply.send(ok(data));
  });

  app.post('/admin/push/send', { preHandler: authenticateAdmin }, async (req, reply) => {
    const body = adminPushSchema.parse(req.body);
    const dataPayload = {
      ...(body.data ?? {}),
      ...(body.deepLink ? { deepLink: body.deepLink } : {}),
    };
    if (body.topic) {
      // Free-text topics are gone: city pushes go through POST /admin/push/topic (allow-list + quiet hours + history).
      return reply.status(400).send({
        ok: false,
        error: { code: 'VALIDATION_ERROR', message: 'Use POST /admin/push/topic for city pushes (pick a city and audience)' },
      });
    }
    if (body.userId) {
      const typ = body.userTyp ?? 'rider';
      // Admin test push: straight to the user's devices (opt-in respected, dead tokens cleaned), no guardrails.
      const tokens = await tokensForUser(typ, body.userId);
      const sent = await sendToTokens(tokens, {
        kind: 'realtime',
        title: body.title,
        body: body.body,
        channelId: typ === 'pilot' ? CHANNELS.pilotAccount : CHANNELS.offers,
        data: dataPayload,
      });
      const r = { sent: sent.success, attempted: sent.targeted, ...(sent.disabled ? { reason: 'fcm_disabled' } : {}) };
      await AdminAuditLog.create({
        actor: req.user.sub,
        action: 'notification.send_one',
        after: { title: body.title, body: body.body, sent: sent.success },
        meta: { userId: body.userId, userTyp: typ },
      });
      await inbox.createInboxNotification({
        userId: body.userId,
        typ,
        title: body.title,
        body: body.body,
        data: dataPayload,
      });
      return reply.send(ok(r));
    }
    return reply.status(400).send({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'topic or userId required' } });
  });

  /** Valid city topics + deep links for the admin dropdowns. */
  app.get('/admin/push/topics', { preHandler: authenticateAdmin }, async (_req, reply) => {
    return reply.send(ok(await topicsPayload()));
  });

  app.post('/admin/push/topic', { preHandler: authenticateAdmin }, async (req, reply) => {
    const body = topicPushSchema.parse(req.body);
    return reply.send(ok(await sendTopicPush(req.user.sub, body)));
  });

  app.get('/admin/push/topic-history', { preHandler: authenticateAdmin }, async (_req, reply) => {
    return reply.send(ok({ items: await topicHistory(20) }));
  });

  app.get('/admin/permissions/stats', { preHandler: authenticateAdmin }, async (_req, reply) => {
    const data = await devices.permissionStats();
    return reply.send(ok(data));
  });
}
