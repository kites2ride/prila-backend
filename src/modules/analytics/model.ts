import { Schema, model, Types } from 'mongoose';

const analyticsEventSchema = new Schema(
  {
    name: { type: String, required: true, index: true },
    app: { type: String, enum: ['customer', 'pilot', 'admin'], required: true, index: true },
    userId: { type: Types.ObjectId },
    sessionId: { type: String },
    props: { type: Schema.Types.Mixed },
    platform: { type: String },
    build: { type: Number },
    at: { type: Date, default: () => new Date() },
  },
  { timestamps: false },
);

analyticsEventSchema.index({ at: -1, name: 1 });
/** Events are deleted by MongoDB after 90 days. Changing this on an existing database needs `migrateAnalyticsIndexes`. */
analyticsEventSchema.index({ at: 1 }, { expireAfterSeconds: 90 * 86_400 });

export const AnalyticsEvent = model('AnalyticsEvent', analyticsEventSchema);
