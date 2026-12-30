import type { FastifyBaseLogger } from 'fastify';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { istToday } from './age.js';
import { OtpSmsDailyCounter } from './model.js';

/** A real Indian mobile number: 10 digits starting 6-9 (TRAI numbering plan). Anything else is never sent an SMS. */
const INDIAN_MOBILE_RE = /^[6-9]\d{9}$/;

/**
 * Normalizes +919XXXXXXXXX / 9XXXXXXXXX / 919XXXXXXXXX (spaces, dashes ok) to digits-only `91XXXXXXXXXX`.
 * Returns null when the number is not a valid Indian mobile (10 digits starting 6-9).
 */
export function normalizeMsisdn(phone: string): string | null {
  const digits = phone.replace(/\D/g, '');
  const ten = digits.length === 10 ? digits : digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : null;
  return ten && INDIAN_MOBILE_RE.test(ten) ? `91${ten}` : null;
}

/** True for a valid Indian mobile in any spelling `normalizeMsisdn` accepts. */
export function isIndianMobile(phone: string): boolean {
  return normalizeMsisdn(phone) !== null;
}

/** `91XXXXXX1234` -> `91******1234`: logs never carry the full number. */
export function maskPhone(phone: string): string {
  const d = phone.replace(/\D/g, '');
  return d.length <= 4 ? '****' : `${d.slice(0, 2)}${'*'.repeat(d.length - 6 > 0 ? d.length - 6 : 2)}${d.slice(-4)}`;
}

const IST_OFFSET_MS = 330 * 60_000; // India has no DST: always UTC+05:30.

/** IST calendar day `YYYY-MM-DD` (the global SMS budget's key) and the seconds until it ends. */
function istDay(now: number): { day: string; secondsLeft: number } {
  const [y, m, d] = istToday(new Date(now));
  const day = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const nextMidnightUtc = Date.UTC(y, m - 1, d + 1) - IST_OFFSET_MS;
  return { day, secondsLeft: Math.max(1, Math.ceil((nextMidnightUtc - now) / 1000)) };
}

function globalLimitError(secondsLeft: number): AppError {
  return new AppError('OTP_GLOBAL_LIMIT', 'OTP service is busy right now. Please try again later.', 429, { retryAfterSec: secondsLeft });
}

/** The global cap only guards real MSG91 spend: off for the console provider and when OTP_GLOBAL_MAX_PER_DAY=0. */
function globalCap(): number {
  const e = env();
  return e.SMS_PROVIDER === 'msg91' ? e.OTP_GLOBAL_MAX_PER_DAY : 0;
}

/**
 * Cheap read-only early check (no write) so a request is refused BEFORE it spends any per-phone budget once today's
 * global SMS cap is reached. The authoritative, atomic claim happens in `sendOtpSms`.
 */
export async function assertGlobalSmsAvailable(log: FastifyBaseLogger, now = Date.now()): Promise<void> {
  const max = globalCap();
  if (max <= 0) return;
  const { day, secondsLeft } = istDay(now);
  const doc = await OtpSmsDailyCounter.findOne({ day }).select('count').lean();
  if ((doc?.count ?? 0) >= max) {
    log.warn({ provider: 'msg91', day, cap: max }, 'OTP global daily SMS cap reached: request refused before sending');
    throw globalLimitError(secondsLeft);
  }
}

/**
 * Atomically claim one unit of today's global SMS budget. Conditional `$inc` (count < max) on the day's doc; the
 * first claim of the day creates it (a duplicate-key race on the unique `day` just retries the `$inc`).
 * Returns the claimed day key (for a refund), null when the cap is off. Throws 429 OTP_GLOBAL_LIMIT when spent.
 */
async function claimGlobalSms(log: FastifyBaseLogger, now: number): Promise<string | null> {
  const max = globalCap();
  if (max <= 0) return null;
  const { day, secondsLeft } = istDay(now);
  for (let attempt = 0; attempt < 2; attempt++) {
    const inc = await OtpSmsDailyCounter.updateOne({ day, count: { $lt: max } }, { $inc: { count: 1 } });
    if (inc.matchedCount === 1) return day;
    try {
      await OtpSmsDailyCounter.create({ day, count: 1 });
      return day;
    } catch (err) {
      // Day doc already exists: either it is at the cap, or a parallel first claim just created it (retry the $inc).
      if ((err as { code?: number }).code !== 11000) throw err;
    }
  }
  // Sanitized: no phone number, no OTP.
  log.warn({ provider: 'msg91', day, cap: max }, 'OTP global daily SMS cap reached: SMS not sent');
  throw globalLimitError(secondsLeft);
}

/** Give a global unit back when MSG91 definitely did not send (best effort: never masks the real error). */
async function refundGlobalSms(day: string | null): Promise<void> {
  if (!day) return;
  try {
    await OtpSmsDailyCounter.updateOne({ day, count: { $gt: 0 } }, { $inc: { count: -1 } });
  } catch {
    /* the unit stays spent: errs on the safe side */
  }
}

function fail(log: FastifyBaseLogger, phone: string, reason: Record<string, unknown>, status = 502): never {
  // Sanitized: never the auth key, the OTP, or the full phone number.
  log.error({ phone: maskPhone(phone), provider: 'msg91', ...reason }, 'OTP SMS send failed');
  throw new AppError('SMS_SEND_FAILED', 'Could not send the OTP SMS. Please try again.', status);
}

/**
 * Sends the 4-digit OTP. `console` provider makes no HTTP call; `msg91` uses the Flow API (built-in fetch, 8s timeout),
 * after claiming one unit of the global daily SMS budget (OTP_GLOBAL_MAX_PER_DAY).
 */
export async function sendOtpSms(
  phone: string,
  code: string,
  log: FastifyBaseLogger,
): Promise<{ sent: boolean; provider: string }> {
  const e = env();
  if (e.SMS_PROVIDER !== 'msg91') {
    if (e.NODE_ENV !== 'production') log.info({ phone: maskPhone(phone), provider: 'console' }, 'SMS (console provider): OTP not sent over the network');
    else log.warn({ provider: 'console' }, 'SMS_PROVIDER is not msg91 in production: OTP was NOT sent');
    return { sent: false, provider: 'console' };
  }

  const mobiles = normalizeMsisdn(phone);
  if (!mobiles) fail(log, phone, { reason: 'invalid_phone' }, 502);

  const globalDay = await claimGlobalSms(log, Date.now());

  let res: Response;
  try {
    res = await fetch(e.MSG91_FLOW_URL, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authkey: e.MSG91_AUTH_KEY,
      },
      body: JSON.stringify({
        template_id: e.MSG91_TEMPLATE_ID,
        short_url: '0',
        realTimeResponse: '1',
        recipients: [{ mobiles, number: code }],
      }),
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    // A timed-out request may still have been delivered (and billed): only a hard network failure is refunded.
    if (!timedOut) await refundGlobalSms(globalDay);
    return fail(log, phone, { reason: timedOut ? 'timeout' : 'network_error' }, 503);
  }

  type Msg91Body = { type?: string; message?: string };
  const json: Msg91Body | null = await res.json().then((j) => j as Msg91Body, () => null);
  if (!(res.ok && json?.type === 'success')) {
    await refundGlobalSms(globalDay);
    return fail(log, phone, { reason: 'rejected', httpStatus: res.status, msg91Type: json?.type, msg91Message: typeof json?.message === 'string' ? json.message.slice(0, 200) : undefined });
  }
  return { sent: true, provider: 'msg91' };
}
