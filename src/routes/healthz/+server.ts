// GET /healthz — liveness; never touches storage (Go: plain "ok").
import type { RequestHandler } from './$types';
import { goResponse } from '#lib/server/auth/http.ts';

export const GET: RequestHandler = () =>
  goResponse('ok', 200, { 'Content-Type': 'text/plain; charset=utf-8' });
