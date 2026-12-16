import { Schema, model } from 'mongoose';

/**
 * One row per physical device token. A token belongs to exactly one user at a time: when a
 * different user signs in on the same phone the row is re-assigned (see registerDeviceToken).
 * The embedded `devices[]` on Rider/Pilot is still written for backward compatibility.
 */
const deviceTokenSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true, index: true },
    role: { type: String, enum: ['customer', 'pilot'], required: true, index: true },
    token: { type: String, required: true, unique: true },
    platform: { type: String, enum: ['android', 'ios', 'web'], required: true },
    appVersion: { type: String },
    /** Stable per-install id sent by newer app builds; powers the shared-device fraud check. */
    deviceId: { type: String, index: true },
    notificationsEnabled: { type: Boolean, default: true },
    promoOptIn: { type: Boolean, default: true },
    lastSeenAt: { type: Date, default: Date.now },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
deviceTokenSchema.index({ userId: 1, role: 1 });

export const DeviceToken = model('DeviceToken', deviceTokenSchema, 'device_tokens');

/**
 * One row per non-transactional push (admin broadcast or automated nudge) actually offered to a user.
 * Powers quiet-hours-independent guardrails: the per-user daily cap, the 8 h cooldown and per-rule cooldowns.
 * Transactional pushes (ride lifecycle, OTP, SOS, KYC) are never logged and never counted.
 * `delivered: false` marks "picked but had no usable device": it still starts the per-rule cooldown
 * (so the cron does not re-pick the same device-less user every run) but does not use up the daily cap.
 */
const sendLogSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, required: true },
  role: { type: String, enum: ['rider', 'pilot'], required: true },
  type: { type: String, enum: ['BROADCAST', 'NUDGE'], required: true },
  ruleKey: { type: String },
  delivered: { type: Boolean, default: true },
  sentAt: { type: Date, default: Date.now },
});
sendLogSchema.index({ userId: 1, sentAt: -1 });
sendLogSchema.index({ ruleKey: 1, sentAt: -1 });
sendLogSchema.index({ sentAt: 1 }, { expireAfterSeconds: 60 * 86_400 }); // nothing needs history past the longest cooldown

export const NotificationSendLog = model('NotificationSendLog', sendLogSchema, 'notification_send_logs');

export const CAMPAIGN_AUDIENCES = [
  'all_customers',
  'all_pilots',
  'inactive_customers_7d',
  'new_customers_0_rides',
  'single_phone',
] as const;
export type CampaignAudience = (typeof CAMPAIGN_AUDIENCES)[number];

export const CAMPAIGN_ROUTES = ['home', 'wallet', 'offers', 'earnings'] as const;

export const CAMPAIGN_STATUSES = ['scheduled', 'sending', 'sent', 'cancelled', 'failed'] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

/** Optional area narrowing of an audience: one city OR a radius around a point (never both). */
export type AreaFilter = { cityId?: string; centerLat?: number; centerLng?: number; radiusKm?: number };

const areaFilterSchema = new Schema(
  {
    cityId: { type: Schema.Types.ObjectId, ref: 'City' },
    centerLat: { type: Number },
    centerLng: { type: Number },
    radiusKm: { type: Number },
  },
  { _id: false },
);

const campaignSchema = new Schema(
  {
    adminId: { type: String, required: true },
    audience: { type: String, enum: CAMPAIGN_AUDIENCES, required: true },
    targetPhone: { type: String },
    title: { type: String, required: true },
    body: { type: String, required: true },
    imageUrl: { type: String },
    deepLinkRoute: { type: String, enum: CAMPAIGN_ROUTES, default: 'home' },
    saveToInbox: { type: Boolean, default: true },
    totalTargeted: { type: Number, default: 0 },
    successCount: { type: Number, default: 0 },
    failureCount: { type: Number, default: 0 },
    /** Rows from before scheduling existed have no status and were all sent immediately. */
    status: { type: String, enum: CAMPAIGN_STATUSES, default: 'sent', index: true },
    scheduledAt: { type: Date, default: null },
    areaFilter: { type: areaFilterSchema, default: undefined },
    startedAt: { type: Date },
    sentAt: { type: Date },
    failureReason: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
campaignSchema.index({ createdAt: -1 });
campaignSchema.index({ status: 1, scheduledAt: 1 });

export const NotificationCampaign = model('NotificationCampaign', campaignSchema, 'notification_campaigns');

/**
 * Every admin city-topic push (who, where, what, Firebase message ids). Powers the "Recent topic pushes" list.
 */
const topicPushLogSchema = new Schema(
  {
    adminId: { type: String, required: true },
    citySlug: { type: String, required: true },
    audience: { type: String, enum: ['customer', 'pilot', 'both'], required: true },
    topics: [{ type: String }],
    title: { type: String, required: true },
    body: { type: String, required: true },
    deepLink: { type: String, default: null },
    urgentOverride: { type: Boolean, default: false },
    results: [
      {
        _id: false,
        topic: String,
        app: String,
        ok: Boolean,
        messageId: { type: String, default: null },
        reason: { type: String, default: null },
      },
    ],
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
topicPushLogSchema.index({ createdAt: -1 });

export const TopicPushLog = model('TopicPushLog', topicPushLogSchema, 'topic_push_logs');
