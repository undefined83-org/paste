// GET is public-or-authed (MountPublic); PATCH is in the authed group.
import { updateSelf } from '#lib/server/api/account.ts';
import { me } from '#lib/server/api/view.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = (event) => me(event);
export const PATCH: RequestHandler = (event) => updateSelf(event);
export const HEAD = methodNotAllowed('GET', 'PATCH');
export const fallback = methodNotAllowed('GET', 'PATCH');
