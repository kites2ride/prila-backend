import { Types } from 'mongoose';
import { AppError } from '../../lib/errors.js';
import { AdminAuditLog } from '../app/model.js';
import { Rider } from '../auth/model.js';
import { ageFromDob, isRiderEligibleForStudentCoupon } from '../auth/age.js';
import { assertRealKycFile, signedGetUrl } from '../uploads/service.js';

const VALID_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;

export type StudentListStatus = 'pending' | 'approved' | 'rejected' | 'all';

function assertRiderId(id: string) {
  if (!Types.ObjectId.isValid(id)) throw new AppError('NOT_FOUND', 'Rider not found', 404);
}

/** Only files this rider uploaded through /uploads/presign (folder "student"). */
function assertOwnKey(riderId: string, key: string) {
  if (!key.startsWith(`student/${riderId}/`) || key.includes('..')) {
    throw new AppError('VALIDATION_ERROR', 'Please upload the photo again', 400);
  }
}

async function notifyRider(riderId: string, event: 'STUDENT_ID_APPROVED' | 'STUDENT_ID_REJECTED', reason?: string) {
  const { notifyEvent } = await import('../push/notificationService.js');
  await notifyEvent(event, riderId, { reason });
}

/* ───────────────────────── rider side ───────────────────────── */

export async function submitStudentId(
  riderId: string,
  body: { collegeName: string; frontKey: string; backKey: string },
  now: Date = new Date(),
) {
  const rider = await Rider.findById(riderId).lean();
  if (!rider) throw new AppError('NOT_FOUND', 'Rider not found', 404);
  if (rider.studentStatus === 'pending') {
    throw new AppError('STUDENT_ID_PENDING', 'Your Student ID is already under review.', 409);
  }
  if (isRiderEligibleForStudentCoupon(rider, now)) {
    throw new AppError('STUDENT_ID_APPROVED', 'Your Student ID is already verified.', 409);
  }
  assertOwnKey(riderId, body.frontKey);
  assertOwnKey(riderId, body.backKey);
  if (body.frontKey === body.backKey) {
    throw new AppError('VALIDATION_ERROR', 'Front and back must be two different photos', 400);
  }
  await Promise.all([assertRealKycFile(body.frontKey, 'Front photo'), assertRealKycFile(body.backKey, 'Back photo')]);

  // Allowed from none / rejected / expired-approved. Atomic so two taps can't double-submit.
  const updated = await Rider.findOneAndUpdate(
    {
      _id: riderId,
      $or: [
        { studentStatus: { $in: ['none', 'rejected', null] } },
        { studentStatus: { $exists: false } },
        { studentStatus: 'approved', studentVerifiedUntil: { $lte: now } },
      ],
    },
    {
      $set: {
        studentStatus: 'pending',
        studentCollegeName: body.collegeName,
        studentIdFrontUrl: body.frontKey,
        studentIdBackUrl: body.backKey,
        studentRejectionReason: null,
        studentSubmittedAt: now,
        studentVerifiedAt: null,
        studentVerifiedUntil: null,
        studentVerified: false,
      },
    },
    { returnDocument: 'after' },
  ).lean();
  if (!updated) throw new AppError('STUDENT_ID_PENDING', 'Your Student ID is already under review.', 409);
  return { studentStatus: 'pending' as const, studentSubmittedAt: updated.studentSubmittedAt };
}

/* ───────────────────────── admin side ───────────────────────── */

export async function pendingStudentCount() {
  return { pending: await Rider.countDocuments({ studentStatus: 'pending' }) };
}

type StudentRow = {
  _id: unknown;
  name?: string | null;
  phone: string;
  dob?: Date | null;
  studentStatus?: string | null;
  studentCollegeName?: string | null;
  studentIdFrontUrl?: string | null;
  studentIdBackUrl?: string | null;
  studentSubmittedAt?: Date | null;
  studentRejectionReason?: string | null;
  studentVerifiedAt?: Date | null;
  studentVerifiedUntil?: Date | null;
};

async function toAdminRow(r: StudentRow) {
  const [front, back] = await Promise.all([
    r.studentIdFrontUrl ? signedGetUrl(r.studentIdFrontUrl, 300) : null,
    r.studentIdBackUrl ? signedGetUrl(r.studentIdBackUrl, 300) : null,
  ]);
  return {
    riderId: String(r._id),
    fullName: r.name ?? null,
    phone: r.phone,
    dob: r.dob ? r.dob.toISOString().slice(0, 10) : null,
    age: ageFromDob(r.dob ?? null),
    status: r.studentStatus ?? 'none',
    studentCollegeName: r.studentCollegeName ?? null,
    studentIdFrontUrl: front,
    studentIdBackUrl: back,
    studentSubmittedAt: r.studentSubmittedAt ?? null,
    studentRejectionReason: r.studentRejectionReason ?? null,
    studentVerifiedAt: r.studentVerifiedAt ?? null,
    studentVerifiedUntil: r.studentVerifiedUntil ?? null,
  };
}

export async function listStudentIds(status: StudentListStatus, page: number, limit: number) {
  const filter: { studentStatus: StudentListStatus | { $in: Array<'pending' | 'approved' | 'rejected'> } } =
    status === 'all' ? { studentStatus: { $in: ['pending', 'approved', 'rejected'] } } : { studentStatus: status };
  const sort: Record<string, 1 | -1> = status === 'pending' ? { studentSubmittedAt: 1 } : { studentSubmittedAt: -1 };
  const [rows, total, pending] = await Promise.all([
    Rider.find(filter as never)
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      .select(
        'name phone dob studentStatus studentCollegeName studentIdFrontUrl studentIdBackUrl studentSubmittedAt studentRejectionReason studentVerifiedAt studentVerifiedUntil',
      )
      .lean(),
    Rider.countDocuments(filter as never),
    Rider.countDocuments({ studentStatus: 'pending' }),
  ]);
  return { items: await Promise.all(rows.map(toAdminRow)), page, limit, total, pending, linksExpireInSec: 300 };
}

export type BulkApproveInput =
  | { mode: 'selected'; ids: string[] }
  | { mode: 'all_pending'; before?: Date };

const NOTIFY_CHUNK = 25;
/** Most IDs one bulk call can approve, whichever mode (the `selected` list has the same limit in routes.ts). */
const BULK_APPROVE_MAX = 100;

/**
 * Same approved fields as a single approve; only rows still `pending` are touched. `all_pending` takes the oldest
 * BULK_APPROVE_MAX, so one click never clears an unlimited queue. Pushes run in the background.
 */
export async function bulkApproveStudentIds(actor: string, input: BulkApproveInput, now: Date = new Date()) {
  const filter: Record<string, unknown> = { studentStatus: 'pending' };
  if (input.mode === 'selected') filter._id = { $in: input.ids };
  else if (input.before) filter.studentSubmittedAt = { $lte: input.before };

  const matched = await Rider.find(filter as never)
    .sort({ studentSubmittedAt: 1, _id: 1 })
    .limit(BULK_APPROVE_MAX)
    .select('_id')
    .lean();
  const requested = input.mode === 'selected' ? input.ids.length : matched.length;
  const until = new Date(now.getTime() + VALID_DAYS * DAY_MS);
  const res = matched.length
    ? await Rider.updateMany(
        { _id: { $in: matched.map((m) => m._id) }, studentStatus: 'pending' },
        {
          $set: {
            studentStatus: 'approved',
            studentVerifiedAt: now,
            studentVerifiedUntil: until,
            studentRejectionReason: null,
            studentVerified: true,
          },
        },
      )
    : { modifiedCount: 0 };
  const approvedCount = res.modifiedCount;
  const skippedCount = Math.max(0, requested - approvedCount);

  await AdminAuditLog.create({
    actor,
    action: 'student_id.bulk_approve',
    key: 'rider',
    before: null,
    after: { adminId: actor, mode: input.mode, approvedCount, ...(input.mode === 'selected' ? { ids: input.ids } : { before: input.before ?? null }) },
    meta: { mode: input.mode },
  });

  if (approvedCount > 0) {
    // Only riders this call actually flipped (a concurrent single approve has a different timestamp).
    void (async () => {
      const flipped = await Rider.find({
        _id: { $in: matched.map((m) => m._id) },
        studentStatus: 'approved',
        studentVerifiedAt: now,
      })
        .select('_id')
        .lean();
      for (let i = 0; i < flipped.length; i += NOTIFY_CHUNK) {
        await Promise.all(
          flipped.slice(i, i + NOTIFY_CHUNK).map((r) => notifyRider(String(r._id), 'STUDENT_ID_APPROVED').catch(() => undefined)),
        );
      }
    })().catch(() => undefined);
  }
  return { approvedCount, skippedCount };
}

export async function reviewStudentId(
  actor: string,
  riderId: string,
  input: { action: 'approve' | 'reject'; rejectionReason?: string },
  now: Date = new Date(),
) {
  assertRiderId(riderId);
  const before = await Rider.findById(riderId).select('studentStatus').lean();
  if (!before) throw new AppError('NOT_FOUND', 'Rider not found', 404);

  if (input.action === 'approve') {
    const until = new Date(now.getTime() + VALID_DAYS * DAY_MS);
    const updated = await Rider.findOneAndUpdate(
      { _id: riderId, studentStatus: 'pending' },
      {
        $set: {
          studentStatus: 'approved',
          studentVerifiedAt: now,
          studentVerifiedUntil: until,
          studentRejectionReason: null,
          studentVerified: true,
        },
      },
      { returnDocument: 'after' },
    ).lean();
    if (!updated) throw new AppError('STUDENT_ID_NOT_PENDING', 'Already reviewed by someone else. Refresh the list.', 409);
    await AdminAuditLog.create({
      actor,
      action: 'student_id.approve',
      key: 'rider',
      before: { studentStatus: before.studentStatus },
      after: { studentStatus: 'approved', studentVerifiedUntil: until },
      meta: { riderId },
    });
    void notifyRider(riderId, 'STUDENT_ID_APPROVED');
    return { riderId, status: 'approved' as const, studentVerifiedUntil: until };
  }

  const reason = input.rejectionReason?.trim();
  if (!reason || reason.length < 3) {
    throw new AppError('VALIDATION_ERROR', 'Write a reason the rider can act on', 400);
  }
  const updated = await Rider.findOneAndUpdate(
    { _id: riderId, studentStatus: 'pending' },
    {
      $set: {
        studentStatus: 'rejected',
        studentRejectionReason: reason,
        studentVerified: false,
        studentVerifiedAt: null,
        studentVerifiedUntil: null,
      },
    },
    { returnDocument: 'after' },
  ).lean();
  if (!updated) throw new AppError('STUDENT_ID_NOT_PENDING', 'Already reviewed by someone else. Refresh the list.', 409);
  await AdminAuditLog.create({
    actor,
    action: 'student_id.reject',
    key: 'rider',
    before: { studentStatus: before.studentStatus },
    after: { studentStatus: 'rejected', reason },
    meta: { riderId },
  });
  void notifyRider(riderId, 'STUDENT_ID_REJECTED', reason);
  return { riderId, status: 'rejected' as const };
}
