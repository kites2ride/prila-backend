/**
 * Pre-deploy config check (run by Jenkins before the running container is replaced).
 * Exits 1 when NODE_ENV is not "production", an OTP bypass flag is on, or any variable is invalid. Prints only the names of
 * the variables (and what NODE_ENV is), never secret values.
 */
import { deployProblems } from '../config/env.js';

const problems = deployProblems();
if (problems.length > 0) {
  console.error('DEPLOY BLOCKED: invalid production environment');
  for (const p of problems) console.error(` - ${p}`);
  process.exit(1);
}
if ((process.env.DEMO_OTP_PHONES ?? '').trim()) {
  console.warn('WARNING: DEMO_OTP_PHONES is set: those numbers log in with a fixed code. Empty it once the store review is done.');
}
console.log('Environment OK');
