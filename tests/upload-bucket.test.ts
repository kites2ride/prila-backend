import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadEnv, resetEnvCache } from '../src/config/env.js';
import { bucketForKey, createPresignedUpload, pilotPhotoUrl, r2Client, signedGetUrl } from '../src/modules/uploads/service.js';
import { presignSchema } from '../src/modules/uploads/schemas.js';

const base = {
  NODE_ENV: 'test',
  MONGODB_URI: 'mongodb://127.0.0.1/unused',
  JWT_SECRET: 'test-jwt-secret-key-32chars!!',
  ADMIN_LOGINS: '{"ops@prila.local":"adminpass"}',
  R2_ACCOUNT_ID: 'acc',
  R2_ACCESS_KEY_ID: 'key',
  R2_SECRET_ACCESS_KEY: 'secret',
  R2_BUCKET: 'pub-bucket',
  R2_PRIVATE_BUCKET: 'priv-bucket',
  UPLOAD_REQUIRE_SIZE: 'false',
  LOG_LEVEL: 'silent',
};
/** Path-style or virtual-hosted style: "<bucket>/<key>" either way. */
const bucketPath = (url: string) => {
  const u = new URL(url);
  const sub = u.hostname.split('.')[0]!;
  return sub === 'acc' ? u.pathname : `/${sub}${u.pathname}`;
};
const pilot = { sub: '65f000000000000000000001', typ: 'pilot' };
const rider = { sub: '65f000000000000000000002', typ: 'access' };
const admin = { sub: 'ops@prila.local', typ: 'admin' };

describe('uploads: private bucket + size cap', () => {
  beforeAll(() => {
    resetEnvCache();
    loadEnv(base);
  });
  afterAll(() => resetEnvCache());

  it('picks the bucket from the key prefix', () => {
    expect(bucketForKey('kyc/p1/a.jpg')).toBe('priv-bucket');
    expect(bucketForKey('student/r1/a.jpg')).toBe('priv-bucket');
    expect(bucketForKey('banners/a.jpg')).toBe('pub-bucket');
  });

  it('uses one R2 client, and signs a pilot photo once per 45 minutes (the link itself lives 60)', async () => {
    expect(r2Client()).toBe(r2Client());
    vi.useFakeTimers({ now: new Date('2026-12-30T10:00:00Z'), toFake: ['Date'] });
    try {
      const first = (await pilotPhotoUrl('kyc/p1/photo.jpg'))!;
      expect(new URL(first).searchParams.get('X-Amz-Expires')).toBe('3600');
      vi.setSystemTime(new Date('2026-12-30T10:44:00Z'));
      expect(await pilotPhotoUrl('kyc/p1/photo.jpg')).toBe(first);
      expect(await pilotPhotoUrl('kyc/p1/new-photo.jpg')).not.toBe(first); // a replaced photo has a new key
      vi.setSystemTime(new Date('2026-12-30T10:46:00Z'));
      expect(await pilotPhotoUrl('kyc/p1/photo.jpg')).not.toBe(first);
    } finally {
      vi.useRealTimers();
    }
  });

  it('presigns KYC and student PUTs into the private bucket, banners into the public one', async () => {
    const kyc = await createPresignedUpload({ folder: 'kyc', contentType: 'image/jpeg' }, pilot);
    expect(bucketPath(kyc.uploadUrl).startsWith('/priv-bucket/kyc/')).toBe(true);
    expect(kyc.publicUrl).toBeNull();
    const stu = await createPresignedUpload({ folder: 'student', contentType: 'image/png' }, rider);
    expect(bucketPath(stu.uploadUrl).startsWith('/priv-bucket/student/')).toBe(true);
    const ban = await createPresignedUpload({ folder: 'banners', contentType: 'image/webp' }, admin);
    expect(bucketPath(ban.uploadUrl).startsWith('/pub-bucket/banners/')).toBe(true);
  });

  it('signed GET for kyc/student keys uses the private bucket', async () => {
    const u = bucketPath((await signedGetUrl('kyc/p1/doc.pdf'))!);
    expect(u.startsWith('/priv-bucket/kyc/p1/')).toBe(true);
    const b = bucketPath((await signedGetUrl('banners/x.webp'))!);
    expect(b.startsWith('/pub-bucket/')).toBe(true);
  });

  it('signs Content-Length when sizeBytes is given and rejects oversize (UPLOAD_MAX_BYTES, default 5 MiB)', async () => {
    const r = await createPresignedUpload({ folder: 'kyc', contentType: 'image/jpeg', sizeBytes: 1234 }, pilot);
    expect(new URL(r.uploadUrl).searchParams.get('X-Amz-SignedHeaders')).toContain('content-length');
    const none = await createPresignedUpload({ folder: 'kyc', contentType: 'image/jpeg' }, pilot);
    expect(new URL(none.uploadUrl).searchParams.get('X-Amz-SignedHeaders')).not.toContain('content-length');
    await expect(createPresignedUpload({ folder: 'kyc', contentType: 'image/jpeg', sizeBytes: 5_242_880 }, pilot)).resolves.toBeTruthy();
    await expect(
      createPresignedUpload({ folder: 'kyc', contentType: 'image/jpeg', sizeBytes: 5_242_881 }, pilot),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(presignSchema.safeParse({ folder: 'kyc', contentType: 'image/jpeg', sizeBytes: 0 }).success).toBe(false);
  });

  it('UPLOAD_MAX_BYTES is configurable', async () => {
    resetEnvCache();
    loadEnv({ ...base, UPLOAD_MAX_BYTES: String(10 * 1024 * 1024) });
    await expect(createPresignedUpload({ folder: 'kyc', contentType: 'image/jpeg', sizeBytes: 8_000_000 }, pilot)).resolves.toBeTruthy();
    await expect(createPresignedUpload({ folder: 'kyc', contentType: 'image/jpeg', sizeBytes: 10_485_761 }, pilot)).rejects.toMatchObject({
      statusCode: 400,
    });
    resetEnvCache();
    loadEnv(base);
  });

  it('sizeBytes is required by default (UPLOAD_REQUIRE_SIZE unset) for every folder, admin included', async () => {
    resetEnvCache();
    const { UPLOAD_REQUIRE_SIZE: _omit, ...noFlag } = base;
    loadEnv(noFlag);
    await expect(createPresignedUpload({ folder: 'kyc', contentType: 'image/jpeg' }, pilot)).rejects.toMatchObject({ statusCode: 400 });
    await expect(createPresignedUpload({ folder: 'student', contentType: 'image/jpeg' }, rider)).rejects.toMatchObject({ statusCode: 400 });
    await expect(createPresignedUpload({ folder: 'banners', contentType: 'image/webp' }, admin)).rejects.toMatchObject({ statusCode: 400 });
    const signed = await createPresignedUpload({ folder: 'kyc', contentType: 'image/jpeg', sizeBytes: 10 }, pilot);
    expect(new URL(signed.uploadUrl).searchParams.get('X-Amz-SignedHeaders')).toContain('content-length');
    resetEnvCache();
    loadEnv({ ...base, UPLOAD_REQUIRE_SIZE: 'true' });
    await expect(createPresignedUpload({ folder: 'kyc', contentType: 'image/jpeg' }, pilot)).rejects.toMatchObject({ statusCode: 400 });
    resetEnvCache();
    loadEnv(base);
  });
});
