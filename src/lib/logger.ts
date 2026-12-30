import pino from 'pino';
import { env } from '../config/env.js';
import { LOG_REDACT, logSerializers } from './logSafe.js';

export function createLogger() {
  const e = env();
  const opts: pino.LoggerOptions = {
    level: e.LOG_LEVEL,
    redact: LOG_REDACT,
    serializers: { err: logSerializers.err },
  };
  if (e.NODE_ENV === 'development') {
    opts.transport = {
      target: 'pino-pretty',
      options: { colorize: true, translateTime: 'SYS:standard' },
    };
  }
  return pino(opts);
}
