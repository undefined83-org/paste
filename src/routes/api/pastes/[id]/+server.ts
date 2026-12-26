import { del, getMeta, update } from '#lib/server/api/api.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = (event) => getMeta(event);
export const PATCH: RequestHandler = (event) => update(event);
export const DELETE: RequestHandler = (event) => del(event);
export const HEAD = methodNotAllowed('GET', 'PATCH', 'DELETE');
export const fallback = methodNotAllowed('GET', 'PATCH', 'DELETE');
