import { servePage } from '#lib/server/api/live.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';
export const GET: RequestHandler = servePage;
export const HEAD: RequestHandler = servePage;
export const fallback = methodNotAllowed('GET', 'HEAD');
