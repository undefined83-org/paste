// Public-or-authed attachment serve (Go: api.Handler.MountPublic).
import { serveAttachment } from '#lib/server/api/raw.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = serveAttachment(false);
export const HEAD: RequestHandler = GET; // headers only; the bytes are never opened (paste#11)
export const fallback = methodNotAllowed('GET', 'HEAD');
