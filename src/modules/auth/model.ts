import { Schema, model, type InferSchemaType, Types } from 'mongoose';

const deviceSchema = new Schema(
  {
    platform: { type: String, enum: ['android', 'ios', 'web'], required: true },
    pushToken: { type: String },
    lastActiveAt: { type: Date },
  },
  { _id: false },
);

const savedPlaceSchema = new Schema(
  {
    label: { type: String, enum: ['home', 'work'], required: true },
    name: { type: String, required: true },
    address: { type: String, default: '' },
    location: {
      type: { type: String, enum: ['Point'], default: 'Point' },
      coordinates: { type: [Number], required: true }, // [lng, lat]
    },
  },
  { _id: false },
);

const riderSchema = new Schema(
  {
    phone: { type: String, required: true, unique: true, index: true },
    savedPlaces: { type: [savedPlaceSchema], default: [] },
    name: { type: String },
    language: { type: String, default: 'en' },
    /** Explicit self-ID — never infer from name (Uber-style heuristics avoided). */
    gender: { type: String, enum: ['female', 'male', 'other', 'unspecified'], default: 'unspecified' },
    /** Birth date as UTC midnight of the chosen calendar day. Server computes age from it (IST). */
    dob: { type: Date, default: null },
    /** Set once a valid DOB is saved; only Admin can change it afterwards. */
    dobLocked: { type: Boolean, default: false },
    /** Fixed 4-digit ride-start PIN (lazily created, see auth/ridePin.ts). Never the login OTP. */
    ridePin: { type: String },
    studentVerified: { type: Boolean, default: false },
    /** Student ID verification (front + back photo). Only Admin review moves it to approved. */
    studentStatus: { type: String, enum: ['none', 'pending', 'approved', 'rejected'], default: 'none', index: true },
    studentCollegeName: { type: String, default: null },
    /** Private storage keys (student/<riderId>/...). Never public URLs. */
    studentIdFrontUrl: { type: String, default: null },
    studentIdBackUrl: { type: String, default: null },
    studentRejectionReason: { type: String, default: null },
    studentSubmittedAt: { type: Date, default: null, index: true },
    studentVerifiedAt: { type: Date, default: null },
    /** Approval + 365 days. After this the rider must re-verify with a current ID. */
    studentVerifiedUntil: { type: Date, default: null },
    cityId: { type: Schema.Types.ObjectId, ref: 'City' },
    citySlug: { type: String },
    locationPermission: { type: String, enum: ['denied', 'whileInUse', 'always', 'unknown'], default: 'unknown' },
    notificationPermission: { type: String, enum: ['granted', 'denied', 'unknown'], default: 'unknown' },
    devices: [deviceSchema],
    status: { type: String, enum: ['active', 'suspended', 'deleted'], default: 'active' },
    /** Self-service account deletion (soft delete / anonymised; rides and ledger rows stay). */
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
    /** Prila Shakthi: pilots cancelled a Shakthi ride because a man boarded. 2 strikes flag the account for ops review. */
    shakthiMismatchStrikes: { type: Number, default: 0 },
    shakthiFlagged: { type: Boolean, default: false },
    /** Set by ops only: this rider can no longer request Shakthi rides. */
    shakthiBlocked: { type: Boolean, default: false },
    /** Pilots rate riders after a trip; same running-total scheme as the pilot's own rating. */
    ratingAvg: { type: Number },
    ratingCount: { type: Number, default: 0 },
    ratingSum: { type: Number },
    /** Own referral code (`PRC` + 5 chars). Unique when present; generated on demand. */
    referralCode: { type: String, uppercase: true, trim: true },
    /** Code of the friend who referred this rider (first-time only). */
    referredByCode: { type: String, uppercase: true, trim: true },
    /** True once the rider requested their first ride. Riders with any ride count as onboarded (lazy check). */
    onboardingCompleted: { type: Boolean, default: false },
    /** When this rider last booked a ride (null = never). Kept so the win-back nudge never has to scan rides. */
    lastRideAt: { type: Date, default: null },
  },
  { timestamps: true },
);
/** Push-token registration and dead-token cleanup look accounts up by token. */
riderSchema.index({ 'devices.pushToken': 1 }, { sparse: true });
riderSchema.index({ status: 1, lastRideAt: 1 });
/** Admin Customers list, newest first (`_id` breaks ties). Without it Mongo reads and sorts ALL riders for every page. */
riderSchema.index({ createdAt: -1, _id: -1 });
riderSchema.index({ referralCode: 1 }, { unique: true, partialFilterExpression: { referralCode: { $type: 'string' } } });

const pilotSchema = new Schema(
  {
    phone: { type: String, required: true, unique: true, index: true },
    name: { type: String },
    language: { type: String, default: 'en' },
    /** From KYC / self-ID — required for Prila Shakti matching. */
    gender: { type: String, enum: ['female', 'male', 'other', 'unspecified'], default: 'unspecified' },
    /** What the pilot said at sign-up. Never used for matching: an admin confirms it from the ID into `gender`. */
    declaredGender: { type: String, enum: ['female', 'male', 'other'] },
    /** UTC midnight of the birth date; the pilot must be 18+. */
    dob: { type: Date },
    /** Optional referral code typed at sign-up. */
    referredByCode: { type: String, uppercase: true, trim: true },
    /** Own referral code (`PRL` + 5 chars). Unique when present; generated on demand. */
    referralCode: { type: String, uppercase: true, trim: true },
    /** True once KYC documents were submitted. Pilots with kycStatus != not_started count as onboarded (lazy check). */
    onboardingCompleted: { type: Boolean, default: false },
    cityId: { type: Schema.Types.ObjectId, ref: 'City' },
    citySlug: { type: String },
    vehicleType: { type: String, enum: ['bike', 'auto', 'parcel', 'logistics'] },
    vehicleNumber: { type: String },
    kycStatus: {
      type: String,
      enum: ['not_started', 'pending', 'approved', 'rejected'],
      default: 'not_started',
    },
    kycRejectReason: { type: String },
    /** Doc ids the admin marked as wrong on the last rejection (pilot re-uploads these). */
    kycRejectedDocs: [{ type: String }],
    /** Private storage keys (kyc/<pilotId>/...). Never public URLs. */
    kycDocs: [
      {
        _id: false,
        docId: { type: String, required: true },
        key: { type: String, required: true },
        /** Second side (DL, RC, Aadhaar). */
        backKey: { type: String },
        /** Typed fields (DL number + expiry, RC details, expiry dates, last 4 digits). Validated by kyc/docs.ts. */
        meta: { type: Map, of: String },
        /**
         * Review state of THIS document: pending (uploaded, awaiting / not yet decided), approved, rejected.
         * (Not uploaded = no entry.) Old documents without it are derived from the pilot's kycStatus.
         */
        status: { type: String, enum: ['pending', 'approved', 'rejected'] },
        /** Admin's per-document reason when this one is sent back; cleared when the pilot re-uploads it. */
        rejectReason: { type: String },
        uploadedAt: { type: Date, default: Date.now },
      },
    ],
    /** Pilot accepted the quick rules when submitting. */
    kycRulesAcceptedAt: { type: Date },
    /** Optional payout destination; the full account number is AES-256-GCM encrypted, never returned by the API. */
    payout: {
      method: { type: String, enum: ['bank', 'upi'] },
      holderName: { type: String },
      accountEnc: { type: String },
      accountLast4: { type: String },
      ifsc: { type: String },
      upiId: { type: String },
      updatedAt: { type: Date },
    },
    kycSubmittedAt: { type: Date, index: true },
    kycReviewedAt: { type: Date },
    kycReviewedBy: { type: String },
    /** Approved KYC selfie, shown to riders on the pilot card. */
    photoKey: { type: String },
    /** Count of rides this pilot cancelled after accepting (no penalty yet; visible to ops). */
    cancelCount: { type: Number, default: 0 },
    /** Times riders cancelled because of this pilot (asked to cancel, extra money, unreachable, ...). Ops review. */
    cancellationFlags: { type: Number, default: 0 },
    online: { type: Boolean, default: false },
    idle: { type: Boolean, default: true },
    shaktiOptIn: { type: Boolean, default: false },
    /** Prila Shakthi-Only Mode: only women riders (default ON once a female pilot is verified at KYC). */
    shakthiOnlyMode: { type: Boolean, default: false },
    /** While Shakthi-Only Mode is ON, still take parcels between 06:00 and 19:00 IST. */
    shakthiAllowDaytimeParcels: { type: Boolean, default: false },
    /** A rider reported a Shakthi identity mismatch: offline and cannot go online until ops review. */
    safetyPaused: { type: Boolean, default: false },
    safetyPausedAt: { type: Date },
    location: {
      type: { type: String, enum: ['Point'] },
      coordinates: { type: [Number] },
    },
    lastLocationAt: { type: Date },
    h3Cell: { type: String },
    locationMockFlagged: { type: Boolean, default: false },
    /** Pings the phone itself marked as mocked / fake GPS (rejected). Fraud visibility. */
    mockLocationCount: { type: Number, default: 0 },
    /** Cash rides this pilot completed with "cash NOT collected" (commission held as disputed dues). Fraud visibility. */
    cashNotCollectedCount: { type: Number, default: 0 },
    locationPermission: { type: String, enum: ['denied', 'whileInUse', 'always', 'unknown'], default: 'unknown' },
    notificationPermission: { type: String, enum: ['granted', 'denied', 'unknown'], default: 'unknown' },
    devices: [deviceSchema],
    status: { type: String, enum: ['active', 'suspended', 'deleted'], default: 'active' },
    suspendReason: { type: String },
    suspendedAt: { type: Date },
    /** Self-service account deletion (DELETE /pilot/account). Set together with status 'deleted'. */
    deletedAt: { type: Date },
    ratingAvg: { type: Number },
    ratingCount: { type: Number, default: 0 },
    /** Exact running total of ratings: the average is sum / count, so it never drifts from rounding. */
    ratingSum: { type: Number },
    upiId: { type: String },
  },
  { timestamps: true },
);

/** Admin Pilots list, newest first (`_id` breaks ties). Without it Mongo reads and sorts ALL pilots for every page. */
pilotSchema.index({ createdAt: -1, _id: -1 });
pilotSchema.index({ location: '2dsphere' });
pilotSchema.index({ 'devices.pushToken': 1 }, { sparse: true });
pilotSchema.index({ referralCode: 1 }, { unique: true, partialFilterExpression: { referralCode: { $type: 'string' } } });

const otpChallengeSchema = new Schema(
  {
    phone: { type: String, required: true, index: true },
    app: { type: String, enum: ['customer', 'pilot'], required: true },
    codeHash: { type: String, required: true },
    expiresAt: { type: Date, required: true, index: true },
    attempts: { type: Number, default: 0 },
    /** OTP requests for this phone in the current hour window (throttle: re-requesting must not reset guesses forever). */
    requestCount: { type: Number, default: 1 },
    windowStartedAt: { type: Date, default: () => new Date() },
    /** When the last SMS went out (resend cooldown). Cleared if the send failed so the user can retry at once. */
    lastSentAt: { type: Date },
  },
  { timestamps: true },
);

otpChallengeSchema.index({ phone: 1, app: 1 });

/**
 * Rolling 24h OTP budget per phone (both apps). Lives outside OtpChallenge so a resend (which resets the
 * per-challenge 5-guess budget) never resets it. Updated only with atomic single-document updates.
 */
const otpPhoneLimitSchema = new Schema(
  {
    phone: { type: String, required: true, unique: true },
    sendWindowStart: { type: Date },
    sendCount: { type: Number, default: 0 },
    /** Last code sent past the daily send cap (one per hour is still allowed). */
    overCapSentAt: { type: Date },
    failWindowStart: { type: Date },
    failCount: { type: Number, default: 0 },
    /** Wrong-code cooldown (OTP_FAIL_LOCK_MINUTES) ends at this time. */
    failLockedUntil: { type: Date },
    touchedAt: { type: Date, default: () => new Date() },
  },
  { timestamps: false },
);

// Idle docs (no activity for 2 days, i.e. both windows long expired) are garbage-collected.
otpPhoneLimitSchema.index({ touchedAt: 1 }, { expireAfterSeconds: 2 * 86_400 });

/**
 * Global OTP SMS counter: one doc per IST calendar day (`day` = YYYY-MM-DD), `count` = MSG91 sends that day.
 * Shared by every API instance. Only drives the OTP_GLOBAL_MAX_PER_DAY alert; it never blocks a login.
 */
const otpSmsDailyCounterSchema = new Schema(
  {
    day: { type: String, required: true, unique: true },
    count: { type: Number, default: 0 },
    createdAt: { type: Date, default: () => new Date() },
  },
  { timestamps: false },
);

// A day's counter is useless after it ends: garbage-collect it after 3 days.
otpSmsDailyCounterSchema.index({ createdAt: 1 }, { expireAfterSeconds: 3 * 86_400 });

const refreshTokenSchema = new Schema(
  {
    jti: { type: String, required: true, unique: true },
    userId: { type: Schema.Types.ObjectId, required: true, index: true },
    typ: { type: String, enum: ['access', 'pilot'], required: true },
    /** One family per login; rotation keeps it. Presenting an already-revoked token revokes the whole family. */
    familyId: { type: String, index: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date },
    /** `superseded`: issued by a rotation whose answer never reached the app, then replaced by another token. */
    revokedBy: { type: String, enum: ['rotation', 'logout', 'reuse', 'admin', 'superseded'] },
    /** `jti` of the token that took over from this one (rotation / superseded). */
    replacedBy: { type: String },
  },
  { timestamps: true },
);

refreshTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/**
 * Server-side revocation list for short-lived bearer tokens that have no refresh record (admin panel tokens).
 * One doc per revoked `jti`; MongoDB deletes it once the token would have expired anyway.
 */
const revokedTokenSchema = new Schema(
  {
    jti: { type: String, required: true, unique: true },
    kind: { type: String, enum: ['admin'], required: true },
    /** Token subject (admin email), for audit only. */
    sub: { type: String },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

revokedTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type RiderDoc = InferSchemaType<typeof riderSchema> & { _id: Types.ObjectId };
export type PilotDoc = InferSchemaType<typeof pilotSchema> & { _id: Types.ObjectId };

export const Rider = model('Rider', riderSchema);
export const Pilot = model('Pilot', pilotSchema);
export const OtpChallenge = model('OtpChallenge', otpChallengeSchema);
export const OtpPhoneLimit = model('OtpPhoneLimit', otpPhoneLimitSchema);
export const OtpSmsDailyCounter = model('OtpSmsDailyCounter', otpSmsDailyCounterSchema);
export const RefreshToken = model('RefreshToken', refreshTokenSchema);
export const RevokedToken = model('RevokedToken', revokedTokenSchema);
