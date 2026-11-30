/**
 * Usage: npm run hash-password -- 'the-password'
 * Prints a hash to put in ADMIN_LOGINS, e.g. {"ops@prila.com":"scrypt$..."}
 * (The password ends up in your shell history; clear it, or use a throwaway shell.)
 */
import { hashPassword } from '../lib/password.js';

const pw = process.argv[2];
if (!pw || pw.length < 10) {
  console.error('Pass a password of at least 10 characters: npm run hash-password -- "<password>"');
  process.exit(1);
}
console.log(await hashPassword(pw));
