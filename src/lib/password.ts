import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';

/**
 * Password hashing with Node's built-in scrypt (memory-hard, no native dependency).
 * Stored format: `scrypt$N$r$p$<salt b64>$<hash b64>`; the cost parameters travel with the hash,
 * so they can be raised later without breaking existing hashes.
 */
const N = 2 ** 15;
const R = 8;
const P = 1;
const KEYLEN = 64;
const PREFIX = 'scrypt$';

function derive(password: string, salt: Buffer, n: number, r: number, p: number, keylen: number): Promise<Buffer> {
  const opts: ScryptOptions = { N: n, r, p, maxmem: 128 * n * r * 2 };
  return new Promise((resolve, reject) => {
    scryptCb(password.normalize('NFKC'), salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export function isHashed(stored: string): boolean {
  return stored.startsWith(PREFIX) && stored.split('$').length === 6;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, N, R, P, KEYLEN);
  return `${PREFIX}${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

/** Constant-time check. Returns false for a malformed hash instead of throwing. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (!isHashed(stored)) return false;
  const [, n, r, p, saltB64, hashB64] = stored.split('$');
  const expected = Buffer.from(hashB64!, 'base64');
  const nn = Number(n);
  const rr = Number(r);
  const pp = Number(p);
  if (!expected.length || !Number.isInteger(nn) || !Number.isInteger(rr) || !Number.isInteger(pp)) return false;
  try {
    const actual = await derive(password, Buffer.from(saltB64!, 'base64'), nn, rr, pp, expected.length);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** Hash checked for unknown emails so response time does not reveal which admin emails exist. */
let dummy: Promise<string> | undefined;
export function dummyHash(): Promise<string> {
  dummy ??= hashPassword(randomBytes(12).toString('hex'));
  return dummy;
}
