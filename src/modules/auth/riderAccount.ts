import { AppError } from '../../lib/errors.js';
import { forgetAccountStatus } from '../../plugins/auth.js';
import { DeviceToken } from '../push/model.js';
import { Ride } from '../rides/model.js';
import { ACTIVE_RIDER_STATUSES } from '../rides/stateMachine.js';
import { Rider } from './model.js';
import { revokeAllRefreshTokens } from './service.js';

/**
 * Play-Store account deletion. Soft delete + anonymise: personal data and sessions go, the rider row
 * (and every ride / ledger row pointing at it) stays so history and money records remain intact.
 * The phone is released (`deleted:<id>`) so the number can sign up again as a brand-new account.
 */
export async function deleteRiderAccount(riderId: string) {
  const active = await Ride.exists({ riderId, status: { $in: ACTIVE_RIDER_STATUSES } });
  if (active) {
    throw new AppError('ACTIVE_RIDE_IN_PROGRESS', 'Finish or cancel your current ride before deleting your account', 409);
  }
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
      },
      $unset: { name: '', email: '', ridePin: '', referredByCode: '' },
    },
  );
  if (res.matchedCount === 0) throw new AppError('UNAUTHORIZED', 'Account not found', 401);
  await Promise.all([
    DeviceToken.deleteMany({ userId: riderId, role: 'customer' }),
    revokeAllRefreshTokens(riderId),
  ]);
  forgetAccountStatus(riderId);
  return { deleted: true };
}
