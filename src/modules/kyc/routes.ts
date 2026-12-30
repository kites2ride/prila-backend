import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ok } from '../../lib/envelope.js';
import { authenticateAdmin, authenticatePilot, authenticateRider } from '../../plugins/auth.js';
import * as kyc from './service.js';
import * as payout from './payout.js';
import * as student from './student.js';
import { PILOT_VEHICLES } from './docs.js';

const dobString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date of birth must be YYYY-MM-DD')
  .refine((v) => {
    const d = new Date(`${v}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'Invalid date of birth');

const profileSchema = z.object({
  language: z.enum(['en', 'te']).optional(),
  citySlug: z.string().trim().min(2).max(60),
  vehicleType: z.enum(PILOT_VEHICLES),
  /** As on Aadhaar / Driving Licence. */
  name: z.string().trim().min(2, 'Enter your full name').max(80),
  dob: dobString,
  gender: z.enum(['female', 'male', 'other']),
  referralCode: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{4,12}$/, 'Referral code is 4 to 12 letters or numbers')
    .optional()
    .or(z.literal('').transform(() => undefined)),
});

const docSchema = z.object({
  /** Storage keys returned by /uploads/presign (folder "kyc"). Photos are compressed by the app first. */
  key: z.string().min(5).max(200),
  backKey: z.string().min(5).max(200).optional(),
  meta: z.record(z.string().max(32), z.union([z.string().max(80), z.number()])).optional(),
});

const submitSchema = z.object({ acceptedRules: z.literal(true, { error: 'Please accept the Prila rules' }) });

const listSchema = z.object({
  status: z.enum(['pending', 'approved', 'rejected']).default('pending'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

const approveSchema = z.object({
  /** Admin-verified gender from the KYC documents. Pilots can never set this themselves. */
  gender: z.enum(['female', 'male', 'other']).optional(),
});

const genderSchema = z.object({ gender: z.enum(['female', 'male', 'other']) });

const rejectSchema = z.object({
  /** Mandatory — shown to the pilot word for word. */
  reason: z.string().trim().min(5, 'Write a reason the pilot can act on (at least 5 letters)').max(500),
  docIds: z.array(z.string().max(32)).max(20).default([]),
  /** Optional reason per document, shown on that document's card in the pilot app. */
  docs: z
    .array(z.object({ docId: z.string().max(32), reason: z.string().trim().min(3).max(300) }))
    .max(20)
    .default([]),
})
  // A rejection must flag at least one document; otherwise every document stays locked and the pilot can only
  // resubmit the same files (an endless reject loop). A document counts as flagged if ticked or given a reason.
  .refine((b) => b.docIds.length + b.docs.length > 0, {
    message: 'Select at least one document for the pilot to re-upload',
    path: ['docIds'],
  });

const studentSubmitSchema = z.object({
  collegeName: z.string().trim().min(3, 'Enter your college name').max(120),
  /** Storage keys returned by /uploads/presign (folder "student"); JPEG/PNG/WebP, compressed by the app. */
  frontKey: z.string().min(5).max(200),
  backKey: z.string().min(5).max(200),
});

const studentListSchema = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'all']).default('pending'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

const studentReviewSchema = z
  .object({
    action: z.enum(['approve', 'reject']),
    rejectionReason: z.string().trim().max(300).optional(),
  })
  .refine((v) => v.action === 'approve' || (v.rejectionReason && v.rejectionReason.length >= 3), {
    message: 'rejectionReason is required to reject',
    path: ['rejectionReason'],
  });

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
const studentBulkSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('selected'), ids: z.array(objectId).min(1).max(100) }),
  z.object({ mode: z.literal('all_pending'), before: z.coerce.date().optional() }),
]);

export async function kycRoutes(app: FastifyInstance) {
  app.get('/pilot/onboarding/cities', { preHandler: authenticatePilot }, async (_req, reply) => {
    return reply.send(ok({ items: await kyc.openCities() }));
  });

  app.put('/pilot/onboarding/profile', { preHandler: authenticatePilot }, async (req, reply) => {
    const body = profileSchema.parse(req.body);
    return reply.send(ok(await kyc.saveProfile(req.user.sub, body)));
  });

  app.put('/pilot/kyc/documents/:docId', { preHandler: authenticatePilot }, async (req, reply) => {
    const { docId } = req.params as { docId: string };
    const body = docSchema.parse(req.body);
    return reply.send(ok(await kyc.saveDocument(req.user.sub, docId, body)));
  });

  app.delete('/pilot/kyc/documents/:docId', { preHandler: authenticatePilot }, async (req, reply) => {
    const { docId } = req.params as { docId: string };
    return reply.send(ok(await kyc.removeDocument(req.user.sub, docId)));
  });

  app.post('/pilot/kyc/submit', { preHandler: authenticatePilot }, async (req, reply) => {
    submitSchema.parse(req.body);
    return reply.send(ok(await kyc.submit(req.user.sub)));
  });

  /* Optional payout destination: add during sign-up or later from Earnings. */
  app.get('/pilot/payout', { preHandler: authenticatePilot }, async (req, reply) => {
    return reply.send(ok(await payout.getPayout(req.user.sub)));
  });

  app.put(
    '/pilot/payout',
    { preHandler: authenticatePilot, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const body = payout.payoutSchema.parse(req.body);
      return reply.send(ok(await payout.savePayout(req.user.sub, body)));
    },
  );

  app.delete('/pilot/payout', { preHandler: authenticatePilot }, async (req, reply) => {
    return reply.send(ok(await payout.clearPayout(req.user.sub)));
  });

  app.get('/pilot/kyc', { preHandler: authenticatePilot }, async (req, reply) => {
    return reply.send(ok(await kyc.status(req.user.sub)));
  });

  app.get('/admin/kyc/count', { preHandler: authenticateAdmin, logLevel: 'warn' }, async (_req, reply) => {
    return reply.send(ok(await kyc.pendingCount()));
  });

  app.get('/admin/kyc', { preHandler: authenticateAdmin }, async (req, reply) => {
    const q = listSchema.parse(req.query);
    return reply.send(ok(await kyc.list(q.status, q.page, q.limit)));
  });

  app.get('/admin/kyc/:pilotId', { preHandler: authenticateAdmin }, async (req, reply) => {
    const { pilotId } = req.params as { pilotId: string };
    return reply.send(ok(await kyc.detail(pilotId)));
  });

  app.post('/admin/kyc/:pilotId/approve', { preHandler: authenticateAdmin }, async (req, reply) => {
    const { pilotId } = req.params as { pilotId: string };
    const body = approveSchema.parse(req.body ?? {});
    return reply.send(ok(await kyc.approve(req.user.sub, pilotId, body.gender)));
  });

  app.patch('/admin/pilots/:pilotId/gender', { preHandler: authenticateAdmin }, async (req, reply) => {
    const { pilotId } = req.params as { pilotId: string };
    const body = genderSchema.parse(req.body);
    return reply.send(ok(await kyc.setGender(req.user.sub, pilotId, body.gender)));
  });

  app.post('/admin/kyc/:pilotId/reject', { preHandler: authenticateAdmin }, async (req, reply) => {
    const { pilotId } = req.params as { pilotId: string };
    const body = rejectSchema.parse(req.body);
    return reply.send(ok(await kyc.reject(req.user.sub, pilotId, body.reason, body.docIds, body.docs)));
  });

  /* Student ID verification (rider) */
  app.post(
    '/rider/student-verification',
    { preHandler: authenticateRider, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const body = studentSubmitSchema.parse(req.body);
      return reply.send(ok(await student.submitStudentId(req.user.sub, body)));
    },
  );

  /* Student ID review (admin). Static paths win over /admin/kyc/:pilotId. */
  app.get('/admin/kyc/students/count', { preHandler: authenticateAdmin, logLevel: 'warn' }, async (_req, reply) => {
    return reply.send(ok(await student.pendingStudentCount()));
  });

  app.get('/admin/kyc/students', { preHandler: authenticateAdmin }, async (req, reply) => {
    const q = studentListSchema.parse(req.query);
    return reply.send(ok(await student.listStudentIds(q.status, q.page, q.limit)));
  });

  app.post('/admin/kyc/students/bulk-approve', { preHandler: authenticateAdmin }, async (req, reply) => {
    const body = studentBulkSchema.parse(req.body);
    return reply.send(ok(await student.bulkApproveStudentIds(req.user.sub, body)));
  });

  app.patch('/admin/kyc/students/:riderId/review', { preHandler: authenticateAdmin }, async (req, reply) => {
    const { riderId } = req.params as { riderId: string };
    const body = studentReviewSchema.parse(req.body);
    return reply.send(ok(await student.reviewStudentId(req.user.sub, riderId, body)));
  });
}
