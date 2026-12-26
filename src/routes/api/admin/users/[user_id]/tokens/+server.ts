import { listTokens, mintToken } from '#lib/server/api/admin.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = (event) => listTokens(event);
export const POST: RequestHandler = (event) => mintToken(event);
export const HEAD = methodNotAllowed('GET', 'POST');
export const fallback = methodNotAllowed('GET', 'POST');
