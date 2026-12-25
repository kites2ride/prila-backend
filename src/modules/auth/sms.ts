import type { FastifyBaseLogger } from 'fastify';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';

/**
 * Normalizes +919XXXXXXXXX / 9XXXXXXXXX / 919XXXXXXXXX (spaces, dashes ok) to digits-only `91XXXXXXXXXX`.
 * Returns null when the number is not a valid Indian mobile.
 */
export function normalizeMsisdn(phone: string): string | null {
  const digits = phone.replace(/\D/g, '');
  const ten = digits.length === 10 ? digits : digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : null;
  return ten && /^[0-9]{10}$/.test(ten) ? `91${ten}` : null;
}

/** `91XXXXXX1234` -> `91******1234`: logs never carry the full number. */
export function maskPhone(phone: string): string {
  const d = phone.replace(/\D/g, '');
  return d.length <= 4 ? '****' : `${d.slice(0, 2)}${'*'.repeat(d.length - 6 > 0 ? d.length - 6 : 2)}${d.slice(-4)}`;
}

function fail(log: FastifyBaseLogger, phone: string, reason: Record<string, unknown>, status = 502): never {
  // Sanitized: never the auth key, the OTP, or the full phone number.
  log.error({ phone: maskPhone(phone), provider: 'msg91', ...reason }, 'OTP SMS send failed');
  throw new AppError('SMS_SEND_FAILED', 'Could not send the OTP SMS. Please try again.', status);
}

/** Sends the 4-digit OTP. `console` provider makes no HTTP call; `msg91` uses the Flow API (built-in fetch, 8s timeout). */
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
    return fail(log, phone, { reason: timedOut ? 'timeout' : 'network_error' }, 503);
  }

  type Msg91Body = { type?: string; message?: string };
  const json: Msg91Body | null = await res.json().then((j) => j as Msg91Body, () => null);
  if (!(res.ok && json?.type === 'success')) {
    return fail(log, phone, { reason: 'rejected', httpStatus: res.status, msg91Type: json?.type, msg91Message: typeof json?.message === 'string' ? json.message.slice(0, 200) : undefined });
  }
  return { sent: true, provider: 'msg91' };
}
