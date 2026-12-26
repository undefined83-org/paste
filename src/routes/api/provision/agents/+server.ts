import { provisionAgent } from '#lib/server/api/provision.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = (event) => provisionAgent(event);
export const fallback = methodNotAllowed('POST');
