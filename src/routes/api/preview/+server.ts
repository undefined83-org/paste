import { preview } from '#lib/server/api/api.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = (event) => preview(event);
export const fallback = methodNotAllowed('POST');
