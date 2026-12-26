// Slug availability: HEAD is the primary verb, GET also mounted.
import { slugCheck } from '#lib/server/api/api.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const HEAD: RequestHandler = (event) => slugCheck(event);
export const GET: RequestHandler = (event) => slugCheck(event);
export const fallback = methodNotAllowed('HEAD', 'GET');
