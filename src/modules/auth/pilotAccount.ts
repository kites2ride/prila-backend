import { AppError } from '../../lib/errors.js';
import { forgetAccountStatus } from '../../plugins/auth.js';
import { PayoutRequest, PilotWallet } from '../ledger/model.js';
import { DeviceToken } from '../push/model.js';
import { Ride } from '../rides/model.js';
import { ACTIVE_PILOT_STATUSES } from '../rides/stateMachine.js';
import { Pilot } from './model.js';
import { SafetyAlert } from '../sos/model.js';
import { rememberDeletedPilotPhone } from './phoneHistory.js';
import { revokeAllRefreshTokens } from './service.js';

/**
 * Play-Store account deletion for pilots. Mirrors `deleteRiderAccount`: soft delete + anonymise.
 * Personal data, push tokens and sessions go; the pilot row stays so rides, ledger entries, wallet,
 * payouts and ratings keep pointing at it (accounting / tax records). The phone is released
 * (`deleted:<id>`) so the number can sign up again as a brand-new pilot, unless this pilot is suspended, paused for safety or
 * has an open safety report: then the hashed number stays banned until ops clear it (phoneHistory.ts).
 *
 * Kept on purpose: KYC document storage keys + vehicle number (safety / regulatory retention for past
 * trips; private, admin-only) and the payout destination while a payout is still requested/approved
 * (so ops can still pay out what the pilot earned).
 *
 * Refused with 409 OUTSTANDING_DUES while the pilot still owes the platform anything (cash-ride commission
 * `duesPaise` or commission under dispute `disputedDuesPaise`): deleting would walk away from the debt.
 */
export async function deletePilotAccount(pilotId: string): Promise<void> {
  const active = await Ride.exists({ pilotId, status: { $in: ACTIVE_PILOT_STATUSES } });
  if (active) {
    throw new AppError('ACTIVE_RIDE', 'Finish or cancel your current ride before deleting your account', 409);
  }
  const wallet = await PilotWallet.findOne({ pilotId }).select('duesPaise disputedDuesPaise').lean();
  const duesPaise = Math.max(0, wallet?.duesPaise ?? 0);
  const disputedDuesPaise = Math.max(0, wallet?.disputedDuesPaise ?? 0);
  if (duesPaise > 0 || disputedDuesPaise > 0) {
    const owed = ((duesPaise + disputedDuesPaise) / 100).toFixed(2);
    throw new AppError(
      'OUTSTANDING_DUES',
      `You have outstanding platform dues of ₹${owed}. Please settle your dues before deleting your account.`,
      409,
      { duesPaise, disputedDuesPaise },
    );
  }
  const payoutPending = await PayoutRequest.exists({ pilotId, status: { $in: ['requested', 'approved'] } });

  const unset: Record<string, ''> = {
    name: '',
    dob: '',
    referralCode: '',
    referredByCode: '',
    photoKey: '',
    upiId: '',
    location: '',
    lastLocationAt: '',
    h3Cell: '',
  };
  if (!payoutPending) unset.payout = '';

  const before = await Pilot.findById(pilotId).select('phone status safetyPaused').lean();
  if (before && before.status !== 'deleted') {
    const underReview =
      before.status !== 'active' ||
      before.safetyPaused === true ||
      (await SafetyAlert.exists({ type: 'SHAKTHI_PILOT_MISMATCH', pilotId, status: 'open' })) !== null;
    // Before the number is released: a failure here must not leave a banned number free.
    await rememberDeletedPilotPhone(pilotId, before.phone, underReview);
  }

  const res = await Pilot.updateOne(
    { _id: pilotId, status: { $ne: 'deleted' } },
    {
      $set: {
        status: 'deleted',
        deletedAt: new Date(),
        phone: `deleted:${pilotId}`,
        online: false,
        idle: false,
        devices: [],
      },
      $unset: unset,
    },
  );
  if (res.matchedCount === 0) throw new AppError('UNAUTHORIZED', 'Account not found', 401);

  const { markPilotOffline } = await import('../dispatch/index.js');
  markPilotOffline(pilotId); // drop from the live dispatch store at once
  await Promise.all([
    DeviceToken.deleteMany({ userId: pilotId, role: 'pilot' }),
    revokeAllRefreshTokens(pilotId),
  ]);
  forgetAccountStatus(pilotId);
}
