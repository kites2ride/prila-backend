import { defineConfig } from 'vitest/config';

/**
 * Security probe suite: in-memory MongoDB, dummy secrets, no network.
 * Run: npm run test:security
 * Each probe asserts the SECURE behaviour, so a failing probe is a confirmed finding.
 *
 * dotenv never overrides variables that already exist, so pinning them here guarantees the
 * developer's real .env (FCM service account, SMS, R2, Maps keys) is never used by these probes.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/security/**/*.probe.ts'],
    testTimeout: 90_000,
    hookTimeout: 90_000,
    fileParallelism: false,
    // vitest 5.1 + Node 26 cannot start the default pools in this environment; vmThreads works.
    pool: 'vmThreads',
    setupFiles: ['tests/security/setup.ts'],
    env: {
      FIREBASE_SERVICE_ACCOUNT_PATH: '',
      FIREBASE_SERVICE_ACCOUNT_JSON: '',
      SMS_PROVIDER: '',
      SMS_API_KEY: '',
      GOOGLE_MAPS_SERVER_KEY: '',
      // Dummy R2 values: presigning is a local HMAC, nothing is sent anywhere.
      R2_ACCOUNT_ID: 'dummyaccount',
      R2_ACCESS_KEY_ID: 'dummykey',
      R2_SECRET_ACCESS_KEY: 'dummysecret',
      R2_BUCKET: 'dummy-bucket',
      R2_PUBLIC_BASE_URL: 'https://cdn.invalid',
    },
  },
});
