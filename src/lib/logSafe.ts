/**
 * Log hygiene shared by both loggers: no phone number, exact GPS point, search text or share token reaches the log files.
 */

/** Indian mobiles (with or without +91 / 0) and coordinates of ~11 m precision or better, wherever they appear in a text. */
const PHONE = /(?<![\w.])(?:(?:\+|%2B)?91[\s-]?|0)?[6-9]\d{4}[\s-]?\d{5}(?!\w)/gi;
const COORD = /-?\b\d{1,3}\.\d{4,}\b/g;

export function scrubText(text: string): string {
  return text.replace(PHONE, '[phone]').replace(COORD, '[coord]');
}

/** Path without query values (`?lat=[…]&search=[…]`) and without the secret in public ride-share links. */
export function safeUrl(url: string): string {
  const [path = '', query] = url.split('?', 2);
  const cleanPath = scrubText(path.replace(/(\/share\/rides\/)[^/]+/, '$1[token]'));
  if (!query) return cleanPath;
  const keys = query.split('&').map((kv) => kv.split('=', 1)[0]).filter(Boolean);
  return `${cleanPath}?${keys.map((k) => `${scrubText(k!)}=…`).join('&')}`;
}

type SafeError = { type: string; message: string; stack: string; [key: string]: unknown };

/** Name, message, stack and code only: Mongo errors also carry the offending values (`keyValue: { phone: … }`). */
export function safeError(err: unknown): SafeError {
  if (!(err instanceof Error)) return { type: typeof err, message: typeof err === 'string' ? scrubText(err) : '', stack: '' };
  const { code, statusCode } = err as { code?: unknown; statusCode?: unknown };
  return {
    type: err.constructor?.name ?? err.name,
    message: scrubText(err.message),
    stack: scrubText(err.stack ?? ''),
    ...(code !== undefined ? { code } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
  };
}

type LoggedRequest = { method: string; url: string; host: string; ip: string; socket?: { remotePort?: number } };

export const logSerializers = {
  req: (req: LoggedRequest) => ({
    method: req.method,
    url: safeUrl(req.url),
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  }),
  err: safeError,
};

export const LOG_REDACT = {
  paths: [
    'req.headers.authorization',
    'password',
    'otp',
    'code',
    'token',
    'refreshToken',
    'accessToken',
    'phone',
    'documentUrl',
    'accountNumber',
    'confirmAccountNumber',
    'ifsc',
    'upiId',
    'location.coordinates',
  ],
  censor: '[REDACTED]',
};
