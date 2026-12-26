import { search } from '#lib/server/api/api.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = (event) => search(event);
export const HEAD = methodNotAllowed('GET');
export const fallback = methodNotAllowed('GET');
