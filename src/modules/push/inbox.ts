import { Schema, model, Types } from 'mongoose';

const notificationSchema = new Schema(
  {
    userId: { type: Types.ObjectId, required: true, index: true },
    typ: { type: String, enum: ['rider', 'pilot'], required: true },
    title: { type: String, required: true },
    body: { type: String, required: true },
    data: { type: Schema.Types.Mixed },
    readAt: { type: Date },
    /** ride | chat | offer | earnings | kyc | safety | account — optional on old rows. */
    category: { type: String },
    /** Exact event code, e.g. RIDE_ASSIGNED. */
    type: { type: String },
    imageUrl: { type: String },
    isRead: { type: Boolean, default: false },
  },
  { timestamps: true },
);

/** Inbox rows are deleted by MongoDB after 90 days. */
notificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 86_400 });

export const AppNotification = model('AppNotification', notificationSchema);

export async function createInboxNotification(input: {
  userId: string;
  typ: 'rider' | 'pilot';
  title: string;
  body: string;
  data?: Record<string, string>;
  category?: string;
  type?: string;
  imageUrl?: string;
}) {
  return AppNotification.create({
    userId: new Types.ObjectId(input.userId),
    typ: input.typ,
    title: input.title,
    body: input.body,
    data: input.data,
    category: input.category,
    type: input.type,
    imageUrl: input.imageUrl,
  } as never);
}

const UNREAD = { isRead: { $ne: true }, readAt: { $exists: false } } as const;

export async function listInbox(userId: string, page: number, limit: number, category?: string) {
  const uid = new Types.ObjectId(userId);
  const filter: Record<string, unknown> = { userId: uid };
  if (category) filter.category = category;
  const [items, total, unreadCount] = await Promise.all([
    AppNotification.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    AppNotification.countDocuments(filter),
    AppNotification.countDocuments({ userId: uid, ...UNREAD }),
  ]);
  return {
    items: items.map((n) => ({
      id: String(n._id),
      title: n.title,
      body: n.body,
      data: n.data,
      category: n.category ?? null,
      type: n.type ?? null,
      imageUrl: n.imageUrl ?? null,
      isRead: Boolean(n.isRead || n.readAt),
      readAt: n.readAt,
      createdAt: n.createdAt,
    })),
    page,
    limit,
    total,
    unreadCount,
  };
}

export async function markAllRead(userId: string) {
  await AppNotification.updateMany(
    { userId: new Types.ObjectId(userId), ...UNREAD },
    { $set: { readAt: new Date(), isRead: true } },
  );
  return { ok: true };
}

export async function markRead(userId: string, id: string) {
  await AppNotification.updateOne(
    { _id: id, userId: new Types.ObjectId(userId) },
    { $set: { readAt: new Date(), isRead: true } },
  );
  return { ok: true };
}
