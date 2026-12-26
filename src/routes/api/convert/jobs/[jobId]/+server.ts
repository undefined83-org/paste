import { cancelJob, getJob } from '#lib/server/api/convert.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = (event) => getJob(event);
export const DELETE: RequestHandler = (event) => cancelJob(event);
export const HEAD = methodNotAllowed('GET', 'DELETE');
export const fallback = methodNotAllowed('GET', 'DELETE');
