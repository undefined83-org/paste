// One server logger: pino JSON lines with level, ISO time, msg and service. Errors go in `err` and pass through
// safeErr, which keeps only a category and known codes, never a message or stack. Callers log a fixed snake_case
// event with ids in fields: log.error({ err, paste }, 'conversion_failed').
import pino, { type DestinationStream, type Logger } from 'pino';
import { readLogLevel } from './config';
import { safeErr } from './safe-err';

/** What the store, converter and worker take, so tests can hand them their own logger. */
export type Log = Pick<Logger, 'info' | 'warn' | 'error'>;

// LOG_LEVEL: fatal, error, warn, info (default), debug, trace or silent; blank or anything else means info.
const wanted = readLogLevel();
const level = Object.hasOwn(pino.levels.values, wanted) || wanted === 'silent' ? wanted : 'info';

export function createLog(destination: DestinationStream = process.stdout, bindings: Record<string, string> = {}): Logger {
  return pino(
    {
      level,
      base: { service: 'paste', ...bindings },
      formatters: { level: (label) => ({ level: label }) },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: {
        paths: ['token', 'password', 'secret', '*.token', '*.password', 'req.headers.authorization', 'req.headers.cookie'],
        censor: '[redacted]',
      },
      serializers: { err: safeErr },
    },
    destination,
  );
}

/** The web process's logger (stdout). */
export const log = createLog();
/** For the operator CLIs, whose stdout carries their output. */
export const stderrLog = createLog(process.stderr, { process: 'cli' });
/** Logs nothing. */
export const quiet: Log = pino({ level: 'silent' });

/** Origin and path only: a URL's userinfo and query never reach a log. */
export function logUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return u.origin + (u.pathname === '/' ? '' : u.pathname);
  } catch {
    return 'invalid';
  }
}
