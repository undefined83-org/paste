import { randomUUID } from 'node:crypto';
import { log } from './logging';

export interface ErrorContext { requestId: string }

/** S3 error codes worth naming in a log line; any other code is logged as `other`. */
const S3_CODES = new Set([
  'AccessDenied', 'NoSuchKey', 'NoSuchBucket', 'NotFound', 'InvalidAccessKeyId', 'SignatureDoesNotMatch',
  'ExpiredToken', 'RequestTimeTooSkewed', 'InvalidBucketName', 'BadDigest', 'InvalidDigest', 'EntityTooLarge',
  'PreconditionFailed', 'RequestTimeout', 'SlowDown', 'InternalError', 'ServiceUnavailable', 'TimeoutError',
]);

/** The S3 status and code of the first SDK error in the cause chain. Never its message, body or headers. */
function s3Fields(error: unknown): Record<string, unknown> {
  let e = error;
  for (let i = 0; i < 8 && e instanceof Error; i++) {
    const metadata = (e as { $metadata?: { httpStatusCode?: unknown } }).$metadata;
    if (metadata && typeof metadata === 'object') {
      const status = metadata.httpStatusCode;
      const code = (e as { Code?: unknown }).Code ?? e.name;
      return {
        ...(Number.isInteger(status) && (status as number) >= 100 && (status as number) <= 599 ? { s3_status: status } : {}),
        s3_code: typeof code === 'string' && S3_CODES.has(code) ? code : 'other',
      };
    }
    if (e.cause === e) break;
    e = e.cause;
  }
  return {};
}

/** One `request_failed` line: the receipt id, the error through safeErr and, for S3 failures, status and code. */
export function logFailure(context: ErrorContext, error: unknown): void {
  log.error({ err: error, request_id: context.requestId, ...s3Fields(error) }, 'request_failed');
}

export function errorContext(requestId?: string): ErrorContext {
  return { requestId: requestId || randomUUID() };
}
