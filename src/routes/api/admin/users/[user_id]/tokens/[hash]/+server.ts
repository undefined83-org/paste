import { revokeToken } from '#lib/server/api/admin.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const DELETE: RequestHandler = (event) => revokeToken(event);
export const fallback = methodNotAllowed('DELETE');
