// GET list / POST create (Go: api.Handler.Mount).
import { create, list } from '#lib/server/api/api.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = (event) => list(event);
export const POST: RequestHandler = (event) => create(event);
export const HEAD = methodNotAllowed('GET', 'POST');
export const fallback = methodNotAllowed('GET', 'POST');
