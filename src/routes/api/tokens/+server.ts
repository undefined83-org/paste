import { listSelfTokens, mintSelfToken } from '#lib/server/api/account.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = (event) => listSelfTokens(event);
export const POST: RequestHandler = (event) => mintSelfToken(event);
export const HEAD = methodNotAllowed('GET', 'POST');
export const fallback = methodNotAllowed('GET', 'POST');
