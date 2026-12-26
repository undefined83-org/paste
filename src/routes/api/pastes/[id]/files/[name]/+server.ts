import { deleteAttachment } from '#lib/server/api/attachments.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

export const DELETE: RequestHandler = (event) => deleteAttachment(event);
export const fallback = methodNotAllowed('DELETE');
