import { AppError } from '../../lib/errors.js';
import { forgetAccountStatus } from '../../plugins/auth.js';
import { DeviceToken } from '../push/model.js';
import { Ride } from '../rides/model.js';
import { ACTIVE_RIDER_STATUSES } from '../rides/stateMachine.js';
import { Rider } from './model.js';
import { markPhoneDeleted, restoreState, type RestoreState } from './phoneHistory.js';
import { isDemoPhone, revokeAllRefreshTokens } from './service.js';

/**
 * Play-Store account deletion. Soft delete + anonymise: personal data and sessions go, the rider row
 * (and every ride / ledger row pointing at it) stays so history and money records remain intact.
 * The phone is anonymised on the row (`deleted:<id>`) and recorded as deleted in the keyed phone history, so the number
 * cannot sign up again: it gets 403 ACCOUNT_DELETED at OTP verify until Admin restores it (once per phone, ever).
 * QA / Play-review demo numbers (DEMO_OTP_PHONES) are exempt from the lockout so store reviewers can repeat the flow.
 */
export async function deleteRiderAccount(riderId: string): Promise<{ deleted: true } & RestoreState> {
  const active = await Ride.exists({ riderId, status: { $in: ACTIVE_RIDER_STATUSES } });
  if (active) {
    throw new AppError('ACTIVE_RIDE_IN_PROGRESS', 'Finish or cancel your current ride before deleting your account', 409);
  }
  const before = await Rider.findOne({ _id: riderId, isDeleted: { $ne: true } }).select('phone referredByCode').lean();
  if (!before) throw new AppError('UNAUTHORIZED', 'Account not found', 401);
  const exempt = isDemoPhone(before.phone);
  // Recorded BEFORE the row is anonymised (the real phone is gone afterwards). Flags only ever go false -> true.
  const restore = exempt
    ? await restoreState(0)
    : await markPhoneDeleted(before.phone, {
        riderId,
        usedReferral: Boolean(before.referredByCode),
        usedFirstRidePromo: Boolean(await Ride.exists({ riderId, status: { $in: ['completed', 'paid'] } })),
      });
  const res = await Rider.updateOne(
    { _id: riderId, isDeleted: { $ne: true } },
    {
      $set: {
        isDeleted: true,
        deletedAt: new Date(),
        status: 'deleted',
        phone: `deleted:${riderId}`,
        savedPlaces: [],
        devices: [],
        studentIdFrontUrl: null,
        studentIdBackUrl: null,
        studentCollegeName: null,
        gender: 'unspecified',
        dobLocked: false,
      },
      $unset: { name: '', email: '', dob: '', ridePin: '', referredByCode: '' },
    },
  );
  if (res.matchedCount === 0) throw new AppError('UNAUTHORIZED', 'Account not found', 401);
  await Promise.all([
    DeviceToken.deleteMany({ userId: riderId, role: 'customer' }),
    revokeAllRefreshTokens(riderId),
  ]);
  forgetAccountStatus(riderId);
  return { deleted: true, ...restore };
}
