// Public-or-authed (Go: api.Handler.MountPublic); canAccess gates it.
import { rendered } from '#lib/server/api/view.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = (event) => rendered(event);
export const HEAD = methodNotAllowed('GET');
export const fallback = methodNotAllowed('GET');
