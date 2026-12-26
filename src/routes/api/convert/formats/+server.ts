import { convertFormats } from '#lib/server/api/convert.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = () => convertFormats();
export const HEAD = methodNotAllowed('GET');
export const fallback = methodNotAllowed('GET');
