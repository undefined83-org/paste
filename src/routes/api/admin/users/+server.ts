import { createUser, listUsers } from '#lib/server/api/admin.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = (event) => listUsers(event);
export const POST: RequestHandler = (event) => createUser(event);
export const HEAD = methodNotAllowed('GET', 'POST');
export const fallback = methodNotAllowed('GET', 'POST');
