import { Schema, model, Types } from 'mongoose';

/** Append-only money movements. Amounts in paise. Positive = credit to `party`. */
const ledgerEntrySchema = new Schema(
  {
    type: {
      type: String,
      enum: [
        'ride_gross',
        'platform_commission',
        'platform_fee',
        'pilot_net',
        'cash_collected',
        'incentive',
        'payout',
        'dues_settlement',
        'adjustment',
        'cancellation_fee',
        'coupon_subsidy',
        /** Commission owed on a cash ride whose cash the pilot reported NOT collected (status 'disputed'). */
        'disputed_dues',
        /** Admin outcome of a disputed cash ride: 'collected' moves it to dues, 'waived' clears it. */
        'dues_dispute_resolution',
      ],
      required: true,
      index: true,
    },
    /**
     * posted (default) = money really moved. pending = non-cash net held until payment is verified (never withdrawable).
     * disputed = cash commission liability under review.
     */
    status: { type: String, enum: ['posted', 'pending', 'disputed', 'resolved'], default: 'posted' },
    party: { type: String, enum: ['pilot', 'platform', 'rider'], required: true, index: true },
    pilotId: { type: Schema.Types.ObjectId, ref: 'Pilot', index: true },
    riderId: { type: Schema.Types.ObjectId, ref: 'Rider', index: true },
    rideId: { type: Schema.Types.ObjectId, ref: 'Ride', index: true },
    payoutId: { type: Schema.Types.ObjectId, ref: 'PayoutRequest' },
    amountPaise: { type: Number, required: true },
    balanceAfterPaise: { type: Number },
    duesAfterPaise: { type: Number },
    currency: { type: String, default: 'INR' },
    idempotencyKey: { type: String, required: true, unique: true },
    meta: { type: Schema.Types.Mixed },
    note: { type: String },
  },
  { timestamps: true },
);

ledgerEntrySchema.index({ pilotId: 1, createdAt: -1 });
ledgerEntrySchema.index({ type: 1, createdAt: -1 });

const pilotWalletSchema = new Schema(
  {
    pilotId: { type: Schema.Types.ObjectId, ref: 'Pilot', required: true, unique: true },
    /** Withdrawable / incentive balance (paise). */
    balancePaise: { type: Number, default: 0 },
    /** Commission owed to platform on cash rides (paise). */
    duesPaise: { type: Number, default: 0 },
    /** Commission on cash rides reported "cash not collected": under admin review, counts toward the dues cap. */
    disputedDuesPaise: { type: Number, default: 0 },
    /** Net of online (non-cash) rides whose payment is not verified server-side. NEVER withdrawable. */
    pendingBalancePaise: { type: Number, default: 0 },
    lifetimeGrossPaise: { type: Number, default: 0 },
    lifetimeNetPaise: { type: Number, default: 0 },
    lifetimeCommissionPaise: { type: Number, default: 0 },
    lifetimeTrips: { type: Number, default: 0 },
    /**
     * Rides already added to this wallet (last 500). The wallet update itself is conditioned on "this ride is not
     * in the list", so a ride can never be credited twice even if two settle calls run at the same instant.
     */
    settledRides: { type: [String], default: [], select: false },
    /**
     * One entry per payout that ever reached this wallet, written in the SAME update as the money it describes:
     * `debited` = money taken, payout not fully closed yet; `settled` = paid and recorded; `void` = rejected (any
     * debit given back). Never trimmed: while an entry exists that payout can not be debited (again).
     */
    payoutDebits: {
      type: [
        new Schema(
          {
            payoutId: { type: String, required: true },
            state: { type: String, enum: ['debited', 'settled', 'void'], required: true },
          },
          { _id: false },
        ),
      ],
      default: [],
      select: false,
    },
  },
  { timestamps: true },
);

/** One row per ride settlement, inserted FIRST (unique key `settle:<rideId>`): the first caller owns the settlement. */
const settlementClaimSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    rideId: { type: String, required: true },
    startedAt: { type: Date, required: true },
    doneAt: { type: Date },
  },
  { timestamps: true },
);

const payoutRequestSchema = new Schema(
  {
    pilotId: { type: Schema.Types.ObjectId, ref: 'Pilot', required: true, index: true },
    amountPaise: { type: Number, required: true },
    status: {
      type: String,
      enum: ['requested', 'approved', 'paid', 'rejected'],
      default: 'requested',
      index: true,
    },
    method: { type: String, enum: ['upi', 'bank', 'manual'], default: 'upi' },
    upiId: { type: String },
    /** Saved KYC destination snapshot at request time (never the full account number). */
    holderName: { type: String },
    accountLast4: { type: String },
    ifsc: { type: String },
    note: { type: String },
    adminNote: { type: String },
    processedAt: { type: Date },
    processedBy: { type: String },
    /** Who approved / who paid, kept apart (`processedBy` is only the last one to act). Admin eyes only. */
    approvedBy: { type: String },
    approvedAt: { type: Date },
    paidBy: { type: String },
    paidAt: { type: Date },
    /** Bank / UPI reference (UTR) of the transfer, typed by the admin who marked it paid. */
    paymentRef: { type: String },
    /** Status the payout was paid / rejected from (audit `before`). */
    previousStatus: { type: String, enum: ['requested', 'approved'] },
    /**
     * true while the payout is requested/approved. Backs a partial UNIQUE index so a pilot can never have two
     * open payouts, even when requests arrive in parallel. Cleared (false) when paid or rejected.
     */
    isOpen: { type: Boolean },
  },
  { timestamps: true },
);

// Explicit name: the auto-generated one (pilotId_1) already belongs to the plain `index: true` on pilotId.
payoutRequestSchema.index(
  { pilotId: 1 },
  { name: 'one_open_payout_per_pilot', unique: true, partialFilterExpression: { isOpen: true } },
);

const incentiveRuleSchema = new Schema(
  {
    code: { type: String, required: true, unique: true },
    title: { type: String, required: true },
    enabled: { type: Boolean, default: false },
    /** Credit pilot wallet this many paise when trigger fires. */
    amountPaise: { type: Number, required: true },
    trigger: {
      type: String,
      enum: ['trips_per_day', 'trips_per_week', 'manual'],
      default: 'trips_per_day',
    },
    threshold: { type: Number, default: 10 },
    /** Trips shorter than this (metres) do not count toward the incentive. Unset = 500. */
    minDistanceMeters: { type: Number },
    /** Trips where the rider paid less than this (paise) do not count. Unset = 1500 (₹15). */
    minFarePaise: { type: Number },
    /** At most this many trips per (rider, pilot) pair per IST day count. Unset = 2. */
    maxTripsPerPairPerDay: { type: Number },
    cityId: { type: Schema.Types.ObjectId, ref: 'City' },
  },
  { timestamps: true },
);

export const LedgerEntry = model('LedgerEntry', ledgerEntrySchema);
export const PilotWallet = model('PilotWallet', pilotWalletSchema);
export const SettlementClaim = model('SettlementClaim', settlementClaimSchema, 'settlement_claims');
export const PayoutRequest = model('PayoutRequest', payoutRequestSchema);
export const IncentiveRule = model('IncentiveRule', incentiveRuleSchema);

export type LedgerId = Types.ObjectId;
