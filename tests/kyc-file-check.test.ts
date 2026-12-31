import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../src/config/env.js';
import { City } from '../src/modules/app/model.js';
import { Pilot, Rider } from '../src/modules/auth/model.js';
import { assertRealKycFile, r2Client, signedGetUrl } from '../src/modules/uploads/service.js';
import { app, setupTestApp } from './helpers.js';

setupTestApp();

/**
 * Fake object storage at the HTTP boundary of the real S3 client: the SDK still builds the request and parses the
 * response (NoSuchKey, InvalidRange, 5xx), but nothing leaves the machine.
 */
const objects = new Map<string, Buffer>();
const requests: Array<{ key: string; range?: string }> = [];
/** Set to make storage answer this error, or `reject` like a dead connection. */
let outage: { status: number; code: string } | 'reject' | null = null;

type FakeReq = { path: string; hostname: string; method: string; headers: Record<string, string> };
const reply = (statusCode: number, body: Buffer | string) => ({
  response: { statusCode, headers: { 'content-type': 'application/xml' } as Record<string, string>, body: Readable.from([Buffer.from(body)]) },
});
const s3Error = (status: number, code: string) =>
  reply(status, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`);

async function fakeStorage(req: FakeReq) {
  const key = decodeURIComponent(req.path).replace(/^\/(priv-bucket\/)?/, '');
  const range = Object.entries(req.headers).find(([k]) => k.toLowerCase() === 'range')?.[1];
  expect(req.method).toBe('GET');
  expect(`${req.hostname}${req.path}`).toContain('priv-bucket');
  requests.push({ key, range });
  if (outage === 'reject') throw Object.assign(new Error('connect ECONNREFUSED'), { name: 'NetworkingError' });
  if (outage) return s3Error(outage.status, outage.code);
  const body = objects.get(key);
  if (!body) return s3Error(404, 'NoSuchKey');
  if (body.length === 0) return s3Error(416, 'InvalidRange');
  const end = Number(/^bytes=0-(\d+)$/.exec(range ?? '')?.[1]);
  return reply(206, body.subarray(0, end + 1));
}

const pad = Buffer.alloc(64, 1);
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), pad]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), pad]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pad]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 2, 3, 4]), Buffer.from('WEBPVP8 '), pad]);
const HTML = Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>');

let before: ReturnType<typeof env>;
let seq = 0;

beforeEach(() => {
  objects.clear();
  requests.length = 0;
  outage = null;
  before = { ...env() };
  Object.assign(env(), {
    R2_ACCOUNT_ID: 'acc', R2_ACCESS_KEY_ID: 'key', R2_SECRET_ACCESS_KEY: 'secret',
    R2_BUCKET: 'pub-bucket', R2_PRIVATE_BUCKET: 'priv-bucket',
  });
  vi.spyOn(r2Client().config.requestHandler, 'handle').mockImplementation(fakeStorage as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(env(), before);
});

const year = new Date().getUTCFullYear();
const EXPIRY = `${year + 3}-06-30`;
const DL_META = { number: 'TS09 20110012345', expiry: EXPIRY };

async function newPilot(extra: Record<string, unknown> = {}) {
  const p = await Pilot.create({ phone: `95${String(10_000_000 + seq++).slice(1)}`, status: 'active', vehicleType: 'bike', ...extra });
  const id = String(p._id);
  return { id, token: app.jwt.sign({ sub: id, typ: 'pilot' }) };
}
type P = Awaited<ReturnType<typeof newPilot>>;
const call = (p: P, method: 'PUT' | 'POST', url: string, payload: object) =>
  app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${p.token}` }, payload });
/** Stores `body` (null = never uploaded) and returns its key. */
function upload(p: P, name: string, body: Buffer | null) {
  const key = `kyc/${p.id}/${name}`;
  if (body) objects.set(key, body);
  return key;
}
/** Reads of this pilot's files only: when one file of a submit fails, the SDK may still be retrying the others. */
const readsOf = (p: P) => requests.filter((r) => r.key.startsWith(`kyc/${p.id}/`));
const savedDocs = async (p: P) => (await Pilot.findById(p.id).lean())!.kycDocs ?? [];

describe('KYC: the uploaded bytes are checked before a document is saved', () => {
  it.each([
    ['PDF', 'a.pdf', PDF], ['JPEG', 'a.jpg', JPEG], ['JPEG (.jpeg)', 'a.jpeg', JPEG], ['PNG', 'a.png', PNG], ['WEBP', 'a.webp', WEBP],
    // Android's image picker re-encodes opaque gallery photos as JPEG and keeps the original name.
    ['JPEG under .png', 'a.png', JPEG], ['JPEG under .webp', 'a.webp', JPEG], ['PNG under .jpg', 'a.jpg', PNG],
  ])('accepts a real %s, reading only the first bytes', async (_n, name, body) => {
    const p = await newPilot();
    const key = upload(p, name, body);
    const res = await call(p, 'PUT', '/pilot/kyc/documents/selfie', { key });
    expect(res.statusCode, res.body).toBe(200);
    expect((await savedDocs(p))[0]).toMatchObject({ docId: 'selfie', key });
    expect(readsOf(p)).toEqual([{ key, range: 'bytes=0-15' }]);
  });

  it.each([
    ['HTML under .pdf', 'a.pdf', HTML], ['HTML under .jpg', 'a.jpg', HTML], ['HTML under .png', 'a.png', HTML], ['HTML under .webp', 'a.webp', HTML],
    ['HTML under .html', 'a.html', HTML], ['a real PDF under an unknown extension', 'a.bin', PDF], ['a photo without an extension', 'a', JPEG],
    ['PNG under .pdf', 'a.pdf', PNG], ['JPEG under .pdf', 'a.pdf', JPEG], ['WEBP under .pdf', 'a.pdf', WEBP],
    ['PDF under .jpg', 'a.jpg', PDF], ['PDF under .png', 'a.png', PDF],
    ['HTML with the PDF mark later on', 'a.pdf', Buffer.from('<html>%PDF-1.7')], ['RIFF that is not WEBP', 'a.webp', Buffer.from('RIFF1234WAVEfmt ')],
    ['a truncated PDF', 'a.pdf', Buffer.from('%PD')], ['a truncated PNG', 'a.png', PNG.subarray(0, 5)], ['a truncated WEBP', 'a.webp', WEBP.subarray(0, 9)],
    ['an empty file', 'a.jpg', Buffer.alloc(0)], ['a file that was never uploaded', 'a.jpg', null],
  ])('rejects %s with 400 and saves nothing', async (_n, name, body) => {
    const p = await newPilot();
    const res = await call(p, 'PUT', '/pilot/kyc/documents/selfie', { key: upload(p, name, body) });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    expect(res.json().error.message).toMatch(/^Profile photo: .*upload (it|the file) again/);
    expect(await savedDocs(p)).toHaveLength(0);
  });

  it('checks the back side too, and names it', async () => {
    const p = await newPilot();
    const key = upload(p, 'front.jpg', JPEG);
    const bad = await call(p, 'PUT', '/pilot/kyc/documents/dl', { key, backKey: upload(p, 'back.pdf', HTML), meta: DL_META });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.message).toContain('(back)');
    expect(await savedDocs(p)).toHaveLength(0);
    const good = await call(p, 'PUT', '/pilot/kyc/documents/dl', { key, backKey: upload(p, 'back2.pdf', PDF), meta: DL_META });
    expect(good.statusCode, good.body).toBe(200);
  });

  it.each([
    ['5xx', { status: 500, code: 'InternalError' }],
    ['access denied', { status: 403, code: 'AccessDenied' }],
    ['a wrong bucket (also a 404, but not the pilot\'s fault)', { status: 404, code: 'NoSuchBucket' }],
    ['no connection', 'reject'],
  ] as const)('storage error (%s): 503, nothing saved, and the same request works once storage is back', async (_n, down) => {
    const p = await newPilot();
    const key = upload(p, 'a.jpg', JPEG);
    outage = down;
    const res = await call(p, 'PUT', '/pilot/kyc/documents/selfie', { key });
    expect(res.statusCode, res.body).toBe(503);
    expect(res.json().error).toMatchObject({ code: 'UPLOAD_FAILED', message: expect.stringContaining('try again') });
    expect(await savedDocs(p)).toHaveLength(0);
    outage = null;
    expect((await call(p, 'PUT', '/pilot/kyc/documents/selfie', { key })).statusCode).toBe(200);
  });

  it('a failed replacement after a rejection leaves the rejected document and status untouched', async () => {
    const p = await newPilot({ kycStatus: 'rejected', kycRejectedDocs: ['selfie'] });
    const old = `kyc/${p.id}/old.jpg`;
    await Pilot.updateOne({ _id: p.id }, { $set: { kycDocs: [{ docId: 'selfie', key: old, status: 'rejected' }] } });
    const res = await call(p, 'PUT', '/pilot/kyc/documents/selfie', { key: upload(p, 'new.pdf', HTML) });
    expect(res.statusCode).toBe(400);
    const after = (await Pilot.findById(p.id).lean())!;
    expect(after).toMatchObject({ kycStatus: 'rejected', kycRejectedDocs: ['selfie'] });
    expect(after.kycDocs![0]).toMatchObject({ key: old, status: 'rejected' });
  });

  it('never reads storage for another pilot\'s key', async () => {
    const [a, b] = [await newPilot(), await newPilot()];
    const res = await call(a, 'PUT', '/pilot/kyc/documents/selfie', { key: upload(b, 'a.jpg', JPEG) });
    expect(res.statusCode).toBe(400);
    expect(readsOf(b)).toHaveLength(0);
  });
});

describe('KYC: final submit looks at the files again', () => {
  async function readyPilot() {
    const city = await City.findOne();
    const p = await newPilot({
      name: 'Ravi Kumar', dob: new Date('1995-01-01'), declaredGender: 'male', cityId: city!._id, citySlug: 'warangal',
    });
    const doc = (docId: string, sides: 1 | 2, meta = {}) => ({
      docId, key: upload(p, `${docId}-f.jpg`, JPEG), ...(sides === 2 ? { backKey: upload(p, `${docId}-b.jpg`, JPEG) } : {}), meta, status: 'pending',
    });
    const kycDocs = [
      doc('selfie', 1), doc('dl', 2, DL_META), doc('rc', 2, { vehicleNumber: 'TS03AB1234' }), doc('vehicle_photo', 1),
      doc('insurance', 1, { expiry: EXPIRY }), doc('aadhaar', 2, { last4: '1234' }),
    ];
    await Pilot.updateOne({ _id: p.id }, { $set: { kycDocs } });
    return p;
  }
  const submit = (p: P) => call(p, 'POST', '/pilot/kyc/submit', { acceptedRules: true });
  const kycStatus = async (p: P) => (await Pilot.findById(p.id).lean())!.kycStatus;

  it('a file swapped after it was saved blocks the submit until it is uploaded again', async () => {
    const p = await readyPilot();
    objects.set(`kyc/${p.id}/dl-b.jpg`, HTML);
    const res = await submit(p);
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error.message).toContain('Driving licence (back)');
    expect(await kycStatus(p)).toBe('not_started');
    objects.set(`kyc/${p.id}/dl-b.jpg`, JPEG);
    expect((await submit(p)).statusCode).toBe(200);
    expect(await kycStatus(p)).toBe('pending');
  });

  it('storage down: 503 and the application is not submitted', async () => {
    const p = await readyPilot();
    outage = { status: 500, code: 'InternalError' };
    expect((await submit(p)).statusCode).toBe(503);
    expect(await kycStatus(p)).toBe('not_started');
  });
});

describe('student ID photos of a rider: same check', () => {
  async function submit(front: Buffer | null, back: Buffer | null) {
    const r = await Rider.create({ phone: `94${String(10_000_000 + seq++).slice(1)}`, name: 'Student', dob: new Date(Date.now() - 19 * 365.25 * 86_400_000) });
    const id = String(r._id);
    const put = (name: string, body: Buffer | null) => {
      const key = `student/${id}/${name}`;
      if (body) objects.set(key, body);
      return key;
    };
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/rider/student-verification',
      headers: { authorization: `Bearer ${app.jwt.sign({ sub: id, typ: 'access' })}` },
      payload: { collegeName: 'NIT Warangal', frontKey: put('front.jpg', front), backKey: put('back.png', back) },
    });
    return { res, status: (await Rider.findById(id).lean())!.studentStatus };
  }

  it('real photos go to review', async () => {
    const { res, status } = await submit(JPEG, PNG);
    expect(res.statusCode, res.body).toBe(200);
    expect(status).toBe('pending');
  });

  it.each([
    ['a web page as the front', HTML, PNG, 'Front photo'],
    ['a back that was never uploaded', JPEG, null, 'Back photo'],
  ])('%s is refused and nothing is saved', async (_n, front, back, label) => {
    const { res, status } = await submit(front, back);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toContain(label);
    expect(status).not.toBe('pending');
  });
});

describe('R2 not configured', () => {
  beforeEach(() => void Object.assign(env(), { R2_ACCOUNT_ID: '', R2_ACCESS_KEY_ID: '' }));

  it('local dev / tests: nothing to read, saved as before', async () => {
    const p = await newPilot();
    expect((await call(p, 'PUT', '/pilot/kyc/documents/selfie', { key: `kyc/${p.id}/a.jpg` })).statusCode).toBe(200);
    expect(readsOf(p)).toHaveLength(0);
  });

  it('production: refused, never saved unverified', async () => {
    Object.assign(env(), { NODE_ENV: 'production' });
    await expect(assertRealKycFile('kyc/p1/a.jpg', 'Profile photo')).rejects.toMatchObject({ statusCode: 503, code: 'UPLOADS_DISABLED' });
  });
});

describe('signedGetUrl: never served as HTML, never opened inline', () => {
  it.each([
    ['kyc/p1/a.pdf', 'application/pdf'], ['kyc/p1/a.jpg', 'image/jpeg'], ['kyc/p1/a.jpeg', 'image/jpeg'], ['kyc/p1/a.PNG', 'image/png'],
    ['student/r1/a.webp', 'image/webp'],
    ['kyc/p1/a.html', 'application/octet-stream'], ['kyc/p1/a.pdf.svg', 'application/octet-stream'], ['kyc/p1/noext', 'application/octet-stream'],
  ])('%s -> attachment, %s', async (key, type) => {
    const q = new URL((await signedGetUrl(key))!).searchParams;
    expect(q.get('response-content-disposition')).toBe('attachment');
    expect(q.get('response-content-type')).toBe(type);
  });
});
