import { Schema, model, Types } from 'mongoose';

export const RIDE_STATUSES = [
  'requested',
  'searching',
  'pilot_assigned',
  'pilot_arriving',
  'pilot_arrived',
  'in_progress',
  'completed',
  'paid',
  'cancelled_by_rider',
  'cancelled_by_pilot',
  'cancelled_by_system',
  'no_pilot_found',
] as const;

export type RideStatus = (typeof RIDE_STATUSES)[number];

const pointSchema = new Schema(
  {
    type: { type: String, enum: ['Point'], default: 'Point' },
    coordinates: { type: [Number], required: true }, // [lng, lat]
  },
  { _id: false },
);

const timelineSchema = new Schema(
  {
    at: { type: Date, required: true },
    from: { type: String },
    to: { type: String, required: true },
    actor: { type: String, enum: ['rider', 'pilot', 'system', 'admin'], required: true },
    actorId: { type: String },
    location: pointSchema,
    note: { type: String },
  },
  { _id: false },
);

const fareBreakdownSchema = new Schema(
  {
    baseFarePaise: Number,
    distancePaise: Number,
    timePaise: Number,
    waitingPaise: Number,
    nightMultiplier: Number,
    rushMultiplier: Number,
    surgeMultiplier: Number,
    trafficExtraSec: Number,
    normalFarePaise: Number,
    priceMultiplier: Number,
    capped: Boolean,
    reasons: { type: [String], default: undefined },
    minimumFarePaise: Number,
    platformFeePaise: Number,
    cancellationFeePaise: Number,
    discountPaise: { type: Number, default: 0 },
    /** Extra the rider added to attract a pilot. Already included in totalPaise. */
    boostPaise: { type: Number, default: 0 },
    couponCode: String,
    totalPaise: Number,
    configVersion: Number,
  },
  { _id: false },
);

const rideSchema = new Schema(
  {
    status: { type: String, enum: RIDE_STATUSES, required: true, index: true },
    riderId: { type: Schema.Types.ObjectId, ref: 'Rider', required: true, index: true },
    pilotId: { type: Schema.Types.ObjectId, ref: 'Pilot', index: true },
    cityId: { type: Schema.Types.ObjectId, ref: 'City', index: true },
    serviceType: {
      type: String,
      enum: ['bike', 'auto', 'parcel', 'logistics'],
      required: true,
    },
    quoteId: { type: String, required: true, index: true },
    pickup: {
      name: String,
      address: String,
      location: { type: pointSchema, required: true },
    },
    drop: {
      name: String,
      address: String,
      location: { type: pointSchema, required: true },
    },
    distanceM: { type: Number, required: true },
    durationSec: { type: Number, required: true },
    /** Google encoded polyline from the estimate; null when straight-line fallback. */
    routePolyline: { type: String, default: null },
    routeSource: { type: String, enum: ['google', 'haversine'], default: 'haversine' },
    fare: fareBreakdownSchema,
    fareTotalPaise: { type: Number, default: 0 },
    /** Rider's fare boost (paise), included in fareTotalPaise. Goes 100% to the pilot. */
    boostPaise: { type: Number, default: 0 },
    /**
     * Admin coupon snapshot (set at booking). Pilot pay is computed on originalFarePaise: Prila absorbs
     * discountPaise (ledger/service.ts). fareTotalPaise = what the rider pays (final + any boost).
     */
    couponId: { type: Schema.Types.ObjectId, ref: 'Coupon' },
    couponCode: { type: String },
    originalFarePaise: { type: Number },
    discountPaise: { type: Number, default: 0 },
    finalFarePaise: { type: Number },
    platformRevenuePaise: { type: Number, default: 0 },
    pilotNetPaise: { type: Number },
    commissionPaise: { type: Number },
    commissionMode: { type: String },
    paymentMethod: { type: String, enum: ['cash', 'upi'], default: 'cash' },
    paymentStatus: { type: String, enum: ['unpaid', 'paid', 'waived'], default: 'unpaid' },
    /** Parcels only: sender pays at pickup or receiver pays at drop. Null = pay at the end (rides). */
    payAt: { type: String, enum: ['pickup', 'drop'], default: null },
    cashCollectedAt: { type: Date },
    /** Cash not collected at completion (e.g. receiver refused) — ops follow up with the sender. */
    paymentIssue: {
      type: new Schema(
        {
          code: { type: String, enum: ['receiver_refused', 'rider_refused', 'other'], required: true },
          at: { type: Date, required: true },
          resolvedAt: { type: Date },
          resolvedBy: { type: String },
          resolutionNote: { type: String },
        },
        { _id: false },
      ),
      default: null,
    },
    /** Pilots who cancelled after accepting; the ride went back to searching each time. */
    pilotCancellations: {
      type: [
        new Schema(
          {
            pilotId: { type: Schema.Types.ObjectId, ref: 'Pilot' },
            at: Date,
            reasonCode: String,
            reasonText: String,
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    /** Start of the current search (book, or re-search after a pilot cancelled). */
    searchStartedAt: { type: Date },
    senderContactViews: { type: Number, default: 0 },
    startOtpHash: { type: String },
    startOtpHint: { type: String }, // never return full OTP after assign except to rider once
    /** Every pilot this ride was ever offered to (history; also the "do not offer again" list). */
    offeredPilotIds: [{ type: Schema.Types.ObjectId, ref: 'Pilot' }],
    /** Only the pilots in the offer that is open RIGHT NOW. accept / skip / the offers list check this, not the history. */
    currentBatchPilotIds: [{ type: Schema.Types.ObjectId, ref: 'Pilot' }],
    /** Monotonic dispatch generation: each search loop claims the next number, so a stale timer from an older loop does nothing. */
    dispatchGen: { type: Number, default: 0 },
    skippedPilotIds: [{ type: Schema.Types.ObjectId, ref: 'Pilot' }],
    matchingAttempt: { type: Number, default: 0 },
    searchExpiresAt: { type: Date },
    acceptDeadlineAt: { type: Date },
    pickupEtaSec: { type: Number },
    /** Set once when the rider has been told the Captain is almost there (RIDE_NEARBY). */
    nearbyNotifiedAt: { type: Date },
    shakthiRequested: { type: Boolean, default: false },
    /** Rider gender at booking time; dispatch reads it without a rider lookup. */
    riderGender: { type: String },
    idempotencyKey: { type: String, index: true },
    cancelReasonCode: { type: String },
    cancelReasonText: { type: String },
    /** Fee charged to the rider for cancelling (paise). 0 = free. */
    cancellationFeePaise: { type: Number, default: 0 },
    riderRating: { type: Number, min: 1, max: 5 },
    pilotRating: { type: Number, min: 1, max: 5 },
    riderRatingTags: [String],
    pilotRatingTags: [String],
    timeline: { type: [timelineSchema], default: [] },
    dispatchLog: {
      type: [
        {
          at: String,
          event: String,
          cells: [String],
          candidateCount: Number,
          pilotIds: [String],
          note: String,
          ms: Number,
        },
      ],
      default: [],
    },
    lastPilotLocation: pointSchema,
    lastPilotLocationAt: { type: Date },
    lastPilotHeading: { type: Number },
  },
  { timestamps: true },
);

rideSchema.index({ 'pickup.location': '2dsphere' });
rideSchema.index({ 'paymentIssue.code': 1, 'paymentIssue.resolvedAt': 1 }, { sparse: true });
rideSchema.index({ status: 1, updatedAt: -1 });
rideSchema.index({ riderId: 1, status: 1 });
/** A rider's newest rides first: recent places, trip history. Without it Mongo loads and sorts ALL of a rider's rides. */
rideSchema.index({ riderId: 1, createdAt: -1 });
rideSchema.index({ pilotId: 1, status: 1 });
/** One booking per (rider, idempotency key): a retried or double-tapped Book returns the same ride, never a second one. */
rideSchema.index(
  { riderId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
);
/** Sweeper: stale searching / requested rides. */
rideSchema.index({ status: 1, searchExpiresAt: 1 });

const quoteSchema = new Schema(
  {
    quoteId: { type: String, required: true, unique: true },
    riderId: { type: Schema.Types.ObjectId, ref: 'Rider', required: true },
    cityId: { type: Schema.Types.ObjectId, ref: 'City', required: true },
    serviceType: { type: String, required: true },
    pickup: { name: String, address: String, location: pointSchema },
    drop: { name: String, address: String, location: pointSchema },
    distanceM: Number,
    durationSec: Number,
    routePolyline: { type: String, default: null },
    routeSource: { type: String, enum: ['google', 'haversine'], default: 'haversine' },
    fare: fareBreakdownSchema,
    expiresAt: { type: Date, required: true, index: true },
    usedAt: { type: Date },
    couponCode: String,
    shakthiRequested: { type: Boolean, default: false },
    signature: { type: String, required: true },
  },
  { timestamps: true },
);

export const Ride = model('Ride', rideSchema);
export const RideQuote = model('RideQuote', quoteSchema);

export type RideId = Types.ObjectId;
