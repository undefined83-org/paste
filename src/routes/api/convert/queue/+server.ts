import { convertQueue } from '#lib/server/api/convert.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = (event) => convertQueue(event);
export const HEAD = methodNotAllowed('GET');
export const fallback = methodNotAllowed('GET');
