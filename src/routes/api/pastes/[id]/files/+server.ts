import { addAttachment, listAttachments } from '#lib/server/api/attachments.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = (event) => listAttachments(event);
export const POST: RequestHandler = (event) => addAttachment(event);
export const HEAD = methodNotAllowed('GET', 'POST');
export const fallback = methodNotAllowed('GET', 'POST');
