// GET /readyz — readiness: SQLite + content directories readable.
import type { RequestHandler } from './$types';
import { app } from '#lib/server/app.ts';
import { goResponse, httpError } from '#lib/server/auth/http.ts';

export const GET: RequestHandler = () => {
  try {
    app().store.ready();
  } catch {
    return httpError('storage unavailable', 503);
  }
  return goResponse('ok', 200, { 'Content-Type': 'text/plain; charset=utf-8' });
};
