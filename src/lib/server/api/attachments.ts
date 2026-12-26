// REST surface for paste attachments (Go: internal/api/attachments.go):
//   GET    /api/pastes/{id}/files          list (paste canAccess)
//   POST   /api/pastes/{id}/files          add (owner-only; multipart "file" + optional "name")
//   DELETE /api/pastes/{id}/files/{name}   remove (owner-only)
import { serverError } from './errors';
import { NotFoundError, ExpiredError, canAccess, validateAttachmentName, type Attachment } from '#lib/server/storage/index.ts';
import { ctx, getPaste, notFoundOrError, parseMultipartForm, type ApiEvent } from './api';
import { rfc3339, status, writeError, writeJSON } from './http';
import type { Attachment as AttachmentSchema } from '#lib/api/paste-schema.ts';
import fs from 'node:fs';
import { formValue, type MultipartForm } from './multipart';
import { deniedJSON, gateRequest } from './protect';
import { hashMultipartForm, parseIdempotencyKey, withIdempotency } from './idempotency';
import { isTextPayload, redactUploadBuffer } from '#lib/server/secret-redaction.ts';

export type AttachmentResp = AttachmentSchema;

export function attachmentToResp(a: Attachment, publicUrl = ctx().publicUrl, redactionsCount = 0): AttachmentResp {
  const r = { name: a.name, url: publicUrl + '/' + a.pasteId + '/files/' + a.name } as AttachmentResp;
  if (a.contentType) r.content_type = a.contentType;
  r.size = a.size;
  r.sha256 = a.sha256;
  r.created_at = rfc3339(a.createdAt);
  if (redactionsCount > 0) r.redactions_count = redactionsCount;
  return r;
}


export async function listAttachments(event: ApiEvent): Promise<Response> {
  const { store } = ctx();
  const pid = event.params.id!;
  const { p, err } = getPaste(store, pid);
  if (err) return err instanceof NotFoundError || err instanceof ExpiredError ? writeError(404, 'not found') : notFoundOrError(err, event);
  if (!canAccess(p!, event.locals.identity.userId)) return writeError(404, 'not found');
  const g = await gateRequest(event, p!);
  if (!g.ok) return deniedJSON(g);
  let rows: Attachment[];
  try {
    rows = store.listAttachments(pid);
  } catch (e) {
    return serverError(event, e);
  }
  return writeJSON(200, { attachments: rows.map((a) => attachmentToResp(a)) });
}

export async function addAttachment(event: ApiEvent): Promise<Response> {
  const { store, maxBody } = ctx();
  const pid = event.params.id!;
  const { p, err } = getPaste(store, pid);
  if (err) return notFoundOrError(err, event);
  const identity = event.locals.identity;
  if (!canAccess(p!, identity.userId)) return writeError(404, 'paste not found');
  if (p!.ownerId === '' || p!.ownerId !== identity.userId) return writeError(403, 'not your paste');
  const idem = parseIdempotencyKey(event.request);
  if (!idem.ok) return idem.res;
  const parsed = await parseMultipartForm(event.request, event.request.headers.get('content-type'), maxBody);
  if (!parsed.ok) return parsed.tooLarge ? writeError(413, 'body exceeds limit') : writeError(400, 'expected multipart/form-data: ' + parsed.error);
  try {
    const requestHash = idem.key !== null ? await hashMultipartForm(event.url, parsed.form, [pid]) : '';
    return await withIdempotency({
      store,
      ownerId: identity.userId,
      route: 'POST /api/pastes/{id}/files',
      key: idem.key,
      requestHash,
      run: () => addFromForm(event, parsed.form, pid),
    });
  } finally {
    await parsed.form.cleanup();
  }
}

async function addFromForm(event: ApiEvent, form: MultipartForm, pid: string): Promise<Response> {
  const { store, maxBody, secretRedactionEnabled } = ctx();
  const parsed = { form };
  const file = parsed.form.files.get('file')?.[0];
  if (!file) return writeError(400, 'file part missing');
  let name = formValue(event.url, parsed.form, 'name');
  if (name === '') name = file.filename;
  const verr = validateAttachmentName(name);
  if (verr) return writeError(400, verr.message);
  let redactionsCount = 0;
  let a: Attachment;
  try {
    if (secretRedactionEnabled && isTextPayload('file', file.contentType, name)) {
      const rawBuf = await fs.promises.readFile(file.path);
      const redacted = redactUploadBuffer(rawBuf, 'file', file.contentType, name);
      if (redacted.buffer.length > maxBody) return writeError(413, 'body exceeds limit');
      redactionsCount = redacted.redactionsCount;
      a = await store.addAttachmentStream(pid, name, file.contentType, [redacted.buffer]);
    } else {
      a = await store.addAttachmentStream(pid, name, file.contentType, fs.createReadStream(file.path));
    }
  } catch (e) {
    return serverError(event, e);
  }
  const headers: Record<string, string> = redactionsCount > 0 ? { 'X-Paste-Redactions': String(redactionsCount) } : {};
  return writeJSON(201, attachmentToResp(a, ctx().publicUrl, redactionsCount), headers);
}

export async function deleteAttachment(event: ApiEvent): Promise<Response> {
  const { store } = ctx();
  const pid = event.params.id!;
  const name = event.params.name!;
  const { p, err } = getPaste(store, pid);
  if (err) return notFoundOrError(err, event);
  const identity = event.locals.identity;
  if (!canAccess(p!, identity.userId)) return writeError(404, 'paste not found');
  if (p!.ownerId === '' || p!.ownerId !== identity.userId) return writeError(403, 'not your paste');
  try {
    await store.removeAttachment(pid, name);
  } catch (e) {
    if (e instanceof NotFoundError) return writeError(404, 'attachment not found');
    return serverError(event, e);
  }
  return status(204);
}
