// REST surface for conversions: paste#9's H.264 copies and paste#37's engine.
//   POST   /api/pastes/{id}/convert    owner-only. {"source": "", "to": "mp3"} = a job (202, the job);
//                                      without "to", paste#9's request unchanged: {"name": ""} = an
//                                      H.264 copy of the paste's own video, else of an attachment
//   GET    /api/pastes/{id}/convert    owner-only; the H.264 copies ("conversions") and every job ("jobs")
//   GET    /api/convert/formats        anyone; what this server's ffmpeg converts, with caps and options
//   GET    /api/convert/jobs/{jobId}   the job's owner; where it stands
//   DELETE /api/convert/jobs/{jobId}   the job's owner; cancels it, nothing is written
//   GET    /api/convert/queue          signed-in; the shared queue, others' private files unnamed
// The output is added as a separate attachment next to the original; both stay downloadable.
import { serverError } from './errors';
import { NotFoundError, canAccess } from '#lib/server/storage/index.ts';
import { app } from '#lib/server/app.ts';
import { ConvertError, conversionResp, jobResp, queueResp } from '#lib/server/convert.ts';
import { ctx, getPaste, notFoundOrError, type ApiEvent } from './api';
import { goStruct, readAndDecodeBody, writeError, writeJSON } from './http';
import { hashRequestParts, parseIdempotencyKey, withIdempotency } from './idempotency';
import { convertJson } from '#lib/api/convert-schema.ts';

const convertReq = goStruct('convertReq', 'api.convertReq', convertJson);
const ONE_KIB = 1024;

/** The paste, when the caller owns it; else the answer to send (a private paste stays a 404). */
function owned(event: ApiEvent): { ok: true } | { ok: false; res: Response } {
  const { p, err } = getPaste(ctx().store, event.params.id!);
  if (err) return { ok: false, res: notFoundOrError(err, event) };
  const uid = event.locals.identity.userId;
  if (!canAccess(p!, uid)) return { ok: false, res: writeError(404, 'paste not found') };
  if (p!.ownerId === '' || p!.ownerId !== uid) return { ok: false, res: writeError(403, 'not your paste') };
  return { ok: true };
}

export async function requestConversion(event: ApiEvent): Promise<Response> {
  const o = owned(event);
  if (!o.ok) return o.res;
  const idem = parseIdempotencyKey(event.request);
  if (!idem.ok) return idem.res;
  let name = '';
  const d = await readAndDecodeBody(event.request, ONE_KIB, convertReq);
  const req = d.ok ? convertJson.parse(d.value) : null;
  if (req) name = req.name;
  else if (!d.ok && !d.eof) return writeError(400, 'invalid json: ' + d.error);
  const requestHash = idem.key !== null ? hashRequestParts([event.params.id!, d.raw]) : '';
  return withIdempotency({
    store: ctx().store,
    ownerId: event.locals.identity.userId,
    route: 'POST /api/pastes/{id}/convert',
    key: idem.key,
    requestHash,
    run: async () => {
      if (req && req.to !== null) return submitJob(event, req.source ?? name, req.to);
      try {
        const c = app().converter.request(event.params.id!, name);
        return writeJSON(202, conversionResp(c, ctx().publicUrl));
      } catch (e) {
        if (e instanceof NotFoundError) return writeError(404, name === '' ? 'not found' : 'attachment not found');
        if (e instanceof ConvertError && e.status < 500) return writeError(e.status, e.message);
        return serverError(event, e, e instanceof ConvertError ? e.status : 500);
      }
    },
  });
}

/** POST {source, to}: a job converting one file to a registry target (paste#37). */
async function submitJob(event: ApiEvent, source: string, to: string): Promise<Response> {
  if (to === '') return writeError(400, 'to is required');
  try {
    const j = await app().converter.submit({ pasteId: event.params.id!, source, to, ownerId: event.locals.identity.userId });
    return writeJSON(202, jobResp(ctx().store, j, ctx().publicUrl));
  } catch (e) {
    if (e instanceof NotFoundError) return writeError(404, source === '' ? 'not found' : 'attachment not found');
    if (e instanceof ConvertError && e.status < 500) return writeError(e.status, e.message);
    return serverError(event, e, e instanceof ConvertError ? e.status : 500);
  }
}

export function listConversions(event: ApiEvent): Response {
  const o = owned(event);
  if (!o.ok) return o.res;
  const { store, publicUrl } = ctx();
  const id = event.params.id!;
  return writeJSON(200, {
    conversions: store.listConversions(id).map((c) => conversionResp(c, publicUrl)),
    jobs: store.listJobs(id).map((j) => jobResp(store, j, publicUrl)),
  });
}

/**
 * GET /api/convert/formats: the registry, as the installed ffmpeg allows. The
 * caps hold for a file already in a paste too; one still to come is also held
 * to the request limit.
 */
export async function convertFormats(): Promise<Response> {
  const { maxBody } = ctx();
  const reg = await app().converter.formats();
  return writeJSON(200, { ...reg, maxUploadBytes: maxBody });
}

/** The job, when the caller asked for it; anyone else gets the 404 a missing job gets. */
function ownJob(event: ApiEvent): { ok: true; id: string } | { ok: false; res: Response } {
  const id = event.params.jobId ?? '';
  const j = id ? ctx().store.getJob(id) : null;
  const uid = event.locals.identity.userId;
  if (!j || uid === '' || j.ownerId !== uid) return { ok: false, res: writeError(404, 'job not found') };
  return { ok: true, id };
}

export function getJob(event: ApiEvent): Response {
  const o = ownJob(event);
  if (!o.ok) return o.res;
  const { store, publicUrl } = ctx();
  return writeJSON(200, jobResp(store, store.getJob(o.id)!, publicUrl));
}

/** DELETE: cancels a queued or running job (200, the job); one that already ended is a 409. */
export function cancelJob(event: ApiEvent): Response {
  const o = ownJob(event);
  if (!o.ok) return o.res;
  const { store, publicUrl } = ctx();
  const before = store.getJob(o.id)!;
  if (before.status !== 'cancelled' && !app().converter.cancel(o.id)) {
    const now = store.getJob(o.id)!;
    if (now.status !== 'cancelled') return writeError(409, `the job already ended (${now.status})`);
  }
  return writeJSON(200, jobResp(store, store.getJob(o.id)!, publicUrl));
}

/** GET /api/convert/queue: what runs, what waits, what ended in the last 10 minutes. */
export function convertQueue(event: ApiEvent): Response {
  return writeJSON(200, queueResp(ctx().store, event.locals.identity.userId));
}
