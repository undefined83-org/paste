import type { ApiEvent } from './api';
import { errorContext, logFailure } from '../errors';
import { writeJSON } from './http';

/** Every handled server error keeps its real exception in the log only. */
export function serverError(event: Pick<ApiEvent, 'locals'>, error: unknown, status = 500): Response {
  const context = errorContext(event.locals.requestId);
  logFailure(context, error);
  return writeJSON(status, { error: status === 503 ? 'storage unavailable' : 'internal server error', request_id: context.requestId });
}
