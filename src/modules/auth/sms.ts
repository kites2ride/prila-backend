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

/** IST calendar day `YYYY-MM-DD` (the global SMS counter's key). */
function istDay(now: number): string {
  const [y, m, d] = istToday(new Date(now));
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** The global counter only watches real MSG91 spend: off for the console provider and when OTP_GLOBAL_MAX_PER_DAY=0. */
function globalCap(): number {
  const e = env();
  return e.SMS_PROVIDER === 'msg91' ? e.OTP_GLOBAL_MAX_PER_DAY : 0;
}

/**
 * Count one SMS against today's global threshold. Alert only: logging in must never stop for everybody because someone
 * is pumping SMS, so reaching OTP_GLOBAL_MAX_PER_DAY logs an error (then again every further 10%) and the SMS still goes
 * out. A counter failure is logged and ignored for the same reason.
 * Returns the counted day key (for a refund), null when the counter is off or failed.
 */
async function countGlobalSms(log: FastifyBaseLogger, now: number): Promise<string | null> {
  const max = globalCap();
  if (max <= 0) return null;
  const day = istDay(now);
  try {
    const inc = () =>
      OtpSmsDailyCounter.findOneAndUpdate({ day }, { $inc: { count: 1 } }, { upsert: true, returnDocument: 'after' }).select('count').lean();
    // Two first-ever sends of the day can race on the unique `day`: the doc exists on the retry.
    const doc = await inc().catch((err: { code?: number }) => {
      if (err.code !== 11000) throw err;
      return inc();
    });
    const count = doc?.count ?? 0;
    const step = Math.max(1, Math.floor(max / 10));
    if (count >= max && (count - max) % step === 0) {
      // Sanitized: no phone number, no OTP.
      log.error({ event: 'otp_global_sms_alert', provider: 'msg91', day, count, threshold: max }, 'ALERT: OTP SMS sent today passed OTP_GLOBAL_MAX_PER_DAY. Logins still work; check for SMS pumping and the MSG91 balance.');
    }
    return day;
  } catch (err) {
    log.error({ event: 'otp_global_sms_counter_failed', err: (err as Error).name }, 'Could not count the OTP SMS');
    return null;
  }
}

/** Give a global unit back when MSG91 definitely did not send (best effort: never masks the real error). */
async function refundGlobalSms(day: string | null): Promise<void> {
  if (!day) return;
  try {
    await OtpSmsDailyCounter.updateOne({ day, count: { $gt: 0 } }, { $inc: { count: -1 } });
  } catch {
    /* the unit stays counted */
  }
}

function fail(log: FastifyBaseLogger, phone: string, reason: Record<string, unknown>, status = 502): never {
  // Sanitized: never the auth key, the OTP, or the full phone number.
  log.error({ phone: maskPhone(phone), provider: 'msg91', ...reason }, 'OTP SMS send failed');
  throw new AppError('SMS_SEND_FAILED', 'Could not send the OTP SMS. Please try again.', status);
}

/** One MSG91 Flow request (built-in fetch, 8s timeout). Throws on timeout / network failure. */
function postFlow(templateId: string, recipient: Record<string, string>): Promise<Response> {
  const e = env();
  return fetch(e.MSG91_FLOW_URL, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authkey: e.MSG91_AUTH_KEY,
    },
    body: JSON.stringify({
      template_id: templateId,
      short_url: '0',
      realTimeResponse: '1',
      recipients: [recipient],
    }),
    signal: AbortSignal.timeout(8000),
  });
}

type Msg91Body = { type?: string; message?: string };
const readFlowBody = (res: Response): Promise<Msg91Body | null> => res.json().then((j) => j as Msg91Body, () => null);

/**
 * Alerts the ops phone that somebody pressed SOS. Never throws and is never awaited by the SOS itself. One retry, since a
 * second SMS does no harm and a missing one might. Whatever stops the SMS is logged as an error (`sos_sms_*`).
 */
export async function sendSosSms(opsPhone: string, input: { role: string; phone: string | null }, log: FastifyBaseLogger): Promise<boolean> {
  const e = env();
  if (e.SMS_PROVIDER !== 'msg91' || !e.MSG91_SOS_TEMPLATE_ID.trim()) {
    log.error({ event: 'sos_sms_not_configured' }, 'SOS raised but NO SMS was sent to ops: set SMS_PROVIDER=msg91 and MSG91_SOS_TEMPLATE_ID');
    return false;
  }
  const mobiles = normalizeMsisdn(opsPhone);
  if (!mobiles) {
    log.error({ event: 'sos_sms_bad_phone' }, 'SOS raised but NO SMS was sent to ops: the SOS alert phone is missing or is not an Indian mobile number');
    return false;
  }
  let reason = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await postFlow(e.MSG91_SOS_TEMPLATE_ID, { mobiles, role: input.role, phone: input.phone ?? 'unknown' });
      const json = await readFlowBody(res);
      if (res.ok && json?.type === 'success') return true;
      reason = `rejected (${res.status})`;
    } catch (err) {
      reason = (err as Error).name;
    }
  }
  log.error({ event: 'sos_sms_failed', phone: maskPhone(opsPhone), reason }, 'SOS raised but the SMS to ops could not be sent');
  return false;
}

/**
 * Sends the login OTP. `console` provider makes no HTTP call; `msg91` uses the Flow API (built-in fetch, 8s timeout),
 * after counting the SMS towards the global daily alert (OTP_GLOBAL_MAX_PER_DAY).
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

  const globalDay = await countGlobalSms(log, Date.now());

  let res: Response;
  try {
    res = await postFlow(e.MSG91_TEMPLATE_ID, { mobiles, number: code });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    // A timed-out request may still have been delivered (and billed): only a hard network failure is refunded.
    if (!timedOut) await refundGlobalSms(globalDay);
    return fail(log, phone, { reason: timedOut ? 'timeout' : 'network_error' }, 503);
  }

  const json = await readFlowBody(res);
  if (!(res.ok && json?.type === 'success')) {
    await refundGlobalSms(globalDay);
    return fail(log, phone, { reason: 'rejected', httpStatus: res.status, msg91Type: json?.type, msg91Message: typeof json?.message === 'string' ? json.message.slice(0, 200) : undefined });
  }
  return { sent: true, provider: 'msg91' };
}
