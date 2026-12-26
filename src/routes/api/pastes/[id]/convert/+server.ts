import { listConversions, requestConversion } from '#lib/server/api/convert.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = (event) => listConversions(event);
export const POST: RequestHandler = (event) => requestConversion(event);
export const HEAD = methodNotAllowed('GET', 'POST');
export const fallback = methodNotAllowed('GET', 'POST');
