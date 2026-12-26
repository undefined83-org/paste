import { AsyncLocalStorage } from 'node:async_hooks';
import { errorContext, logFailure, type ErrorContext } from '../errors';

const context = new AsyncLocalStorage<ErrorContext>();

export function withToolContext<T>(requestId: string | undefined, run: () => T): T {
  return context.run(errorContext(requestId), run);
}

/** Internal details stay in the log; even an empty exception gets a receipt. */
export function storageFailure(error: unknown, operation = 'tool'): Error {
  const current = context.getStore() ?? errorContext();
  logFailure(current, error);
  return new Error(`${operation} failed: storage error (request_id ${current.requestId})`);
}

export function fallbackMessage(): string {
  const current = context.getStore() ?? errorContext();
  return `tool failed: internal error (request_id ${current.requestId})`;
}
