import { revokeSelfToken } from '#lib/server/api/account.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const DELETE: RequestHandler = (event) => revokeSelfToken(event);
export const fallback = methodNotAllowed('DELETE');
