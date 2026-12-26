import { setUserActive } from '#lib/server/api/admin.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = setUserActive(true);
export const fallback = methodNotAllowed('POST');
