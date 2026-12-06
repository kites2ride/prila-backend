/**
 * Pre-deploy config check (run by Jenkins before the running container is replaced).
 * Exits 1 and prints only the names of invalid variables, never their values.
 */
import { validateEnvSafe } from '../config/env.js';

const problems = validateEnvSafe();
if (problems.length > 0) {
  console.error('Invalid production environment:');
  for (const p of problems) console.error(` - ${p}`);
  process.exit(1);
}
console.log('Environment OK');
