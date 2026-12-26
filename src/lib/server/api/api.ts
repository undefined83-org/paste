// JSON REST handlers for paste creation, retrieval, listing, update and
// deletion (Go: internal/api/api.go). Identity comes from
// event.locals.identity (set by hooks.server.ts); auth gating for the
// authed /api/* group happens centrally in hooks, as Go's router did.
import { serverError } from './errors';
import { previewJson } from '#lib/api/account-schema.ts';
import { createPasteJson, updatePasteJson, type Paste as PasteSchema } from '#lib/api/paste-schema.ts';
import { liveStatus, type LiveStatus } from '#lib/server/live.ts';
import type { RequestEvent } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import {
  canAccess,
  ConflictError,
  ExpiredError,
  NotFoundError,
  KIND_FILE,
  KIND_IMAGE,
  KIND_TEXT,
  KIND_VIDEO,
  normalizeVisibility,
  viewsRemaining,
  type Paste,
  type PasteKind,
  type Store,
  type Visibility,
} from '#lib/server/storage/index.ts';
import { newId, validateSlug } from '#lib/server/id.ts';
import { wholeDocument, LIVE_CAP } from '#lib/live.ts';
import { markdownLiveForPaste } from '#lib/server/render.ts';
import { pageDocument } from '#lib/server/live-document.ts';
import { renderMarkdown } from '#lib/server/render.ts';
import { createExpiry, parseExpiry } from './expiry';
import { mediaResp, type MediaResp } from '../media';
import { headerPassword, isProtected, NO_PASSWORD, preparePassword, type PreparedPassword } from '#lib/server/password.ts';
import { deniedJSON, gateRequest } from './protect';
import { MaxBytesError } from '#lib/server/auth/middleware.ts';
import {
  BodyTooLargeError,
  decodeBody,
  mediaType,
  rawHeaderValue,
  readAndDecodeBody,
  readBody,
  rfc3339,
  status,
  httpError,
  writeError,
  writeJSON,
  goStruct,
} from './http';
import {
  canonicalQuery,
  hashMultipartForm,
  hashRequestParts,
  parseIdempotencyKey,
  redactGeneratedPasswordBody,
  withIdempotency,
} from './idempotency';
import { detectContentType, detectContentTypeFromFile, goExt, typeByExtension } from './mime';
import fs from 'node:fs';
import { boundaryOf, formValue, MultipartError, parseMultipartStream, type FilePart, type MultipartForm } from './multipart';
import { isTextPayload, redactUploadBuffer } from '#lib/server/secret-redaction.ts';

export type ApiEvent = Pick<RequestEvent, 'request' | 'url' | 'params' | 'locals'> &
  Partial<Pick<RequestEvent, 'getClientAddress'>>;

export const ctx = () => {
  const a = app();
  return {
    store: a.store,
    publicUrl: a.config.publicUrl,
    maxBody: a.config.maxBody,
    secretRedactionEnabled: a.config.secretRedactionEnabled,
  };
};

// ---- wire shapes -----------------------------------------------------------

/** The paste body of every paste response (src/lib/api/paste-schema.ts). */
export type PasteResp = PasteSchema;

/** Go (*Handler).toResp — field order and omitempty as in pasteResp. */
export async function toResp(p: Paste, publicUrl = ctx().publicUrl): Promise<PasteResp> {
  const r: PasteResp = {
    live: !!p.live,
    live_status: await liveStatus(ctx().store, p),
    id: p.id,
    url: publicUrl + '/' + p.id,
    raw_url: publicUrl + '/' + p.id + '/raw',
    kind: p.kind,
  } as PasteResp;
  if (p.filename) r.filename = p.filename;
  if (p.contentType) r.content_type = p.contentType;
  r.size = p.size;
  if (p.language) r.language = p.language;
  if (p.visibility) r.visibility = p.visibility;
  r.created_at = rfc3339(p.createdAt);
  if (p.updatedAt) r.updated_at = rfc3339(p.updatedAt);
  if (p.expiresAt) r.expires_at = rfc3339(p.expiresAt);
  if (p.ownerName) r.owner = p.ownerName;
  r.protected = isProtected(p);
  if (p.maxViews != null) {
    r.max_views = p.maxViews;
    r.views_remaining = viewsRemaining(p) ?? 0;
  }
  if (p.encrypted) r.encrypted = true;
  return r;
}

/** toResp plus the paste's media facts (paste#9), for single-paste responses. */
export async function toRespWithMedia(p: Paste, publicUrl = ctx().publicUrl): Promise<PasteResp> {
  const r = await toResp(p, publicUrl);
  if (p.kind === KIND_VIDEO) {
    const m = mediaResp(ctx().store.getMedia(p.id, '', p.blobRef));
    if (m) r.media = m;
  }
  return r;
}

export const MAX_VIEWS_MIN = 1;
export const MAX_VIEWS_MAX = 100;

/** Validates optional max_views (1..100). Null/empty means unlimited. */
export function parseMaxViews(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (trimmed === '') return null;
    if (!/^[+-]?\d+$/.test(trimmed)) {
      throw new Error(`max_views must be an integer between ${MAX_VIEWS_MIN} and ${MAX_VIEWS_MAX}`);
    }
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n < MAX_VIEWS_MIN || n > MAX_VIEWS_MAX) {
      throw new Error(`max_views must be an integer between ${MAX_VIEWS_MIN} and ${MAX_VIEWS_MAX}`);
    }
    return n;
  }
  if (!Number.isInteger(v) || v < MAX_VIEWS_MIN || v > MAX_VIEWS_MAX) {
    throw new Error(`max_views must be an integer between ${MAX_VIEWS_MIN} and ${MAX_VIEWS_MAX}`);
  }
  return v;
}

/**
 * Go parseVisibility: empty → unlisted; unknown non-empty → error so API
 * clients learn about typos.
 */
export function parseVisibility(s: string): Visibility {
  switch (s.trim().toLowerCase()) {
    case '': return 'unlisted';
    case 'public': return 'public';
    case 'unlisted': return 'unlisted';
    case 'private': return 'private';
    default: throw new Error(`invalid visibility ${goQuote(s)} (want public|unlisted|private)`);
  }
}

/** Go %q for a string (strconv.Quote, ASCII-printable subset + escapes). */
export function goQuote(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (c === 0x07) out += '\\a';
    else if (c === 0x08) out += '\\b';
    else if (c === 0x0c) out += '\\f';
    else if (c === 0x0a) out += '\\n';
    else if (c === 0x0d) out += '\\r';
    else if (c === 0x09) out += '\\t';
    else if (c === 0x0b) out += '\\v';
    else if (c < 0x20 || c === 0x7f) out += '\\x' + c.toString(16).padStart(2, '0');
    else if (c === 0xfffd) out += '\\ufffd';
    else out += ch;
  }
  return out + '"';
}

export function textContentTypeFor(filename: string): string {
  if (filename !== '') {
    const ct = typeByExtension(goExt(filename));
    if (ct !== '') return ct;
  }
  return 'text/plain; charset=utf-8';
}

export async function contentTypeFor(filename: string, body: Uint8Array, kind: string): Promise<string> {
  if (filename !== '') {
    const ct = typeByExtension(goExt(filename));
    if (ct !== '') return ct;
  }
  if (kind === KIND_TEXT) return 'text/plain; charset=utf-8';
  return detectContentType(body);
}

export function kindFromContentType(ct: string): PasteKind {
  if (ct.startsWith('image/')) return KIND_IMAGE;
  if (ct.startsWith('video/')) return KIND_VIDEO;
  if (ct.startsWith('text/')) return KIND_TEXT;
  return KIND_FILE;
}

/** strconv.Atoi with the error ignored (Go handlers did `n, _ := Atoi`). */
export function goAtoi(s: string): number {
  if (!/^[+-]?[0-9]+$/.test(s)) return 0;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : 0;
}

/**
 * GetPaste with Go's (p, err) shape: an expired paste comes back together
 * with its error so handlers that act on expired rows (update, delete) can.
 */
export function getPaste(store: Store, id: string): { p: Paste | null; err: unknown } {
  try {
    return { p: store.getPaste(id), err: null };
  } catch (e) {
    if (e instanceof ExpiredError) return { p: e.paste, err: e };
    return { p: null, err: e };
  }
}

const isNotFoundOrExpired = (e: unknown) => e instanceof NotFoundError || e instanceof ExpiredError;
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function notFoundOrError(err: unknown, event: ApiEvent): Response {
  if (isNotFoundOrExpired(err)) return writeError(404, 'paste not found');
  return serverError(event, err);
}

/** Go writePersistError: conflict → 409, "slug …" validation → 400, else 500. */
export function writePersistError(err: unknown, event: ApiEvent): Response {
  if (err instanceof ConflictError) return writeError(409, errMsg(err));
  if (errMsg(err).startsWith('slug ')) return writeError(400, errMsg(err));
  return serverError(event, err);
}

// ---- persist -----------------------------------------------------------------

export interface PersistOpts {
  visibility: Visibility;
  /** Caller-chosen short link; '' = auto-generate. */
  slug: string;
  /** Encoded password hash ('' = none) and whether it was generated (paste#13). */
  live?: boolean;
  password?: PreparedPassword;
  maxViews?: number | null;
  encrypted?: boolean;
}

// ---- password inputs (paste#13) --------------------------------------------

export { NO_PASSWORD, preparePassword, type PreparedPassword } from '#lib/server/password.ts';

/** A password never travels in the URL: refuse the request rather than ignore the field. */
export function passwordInQuery(url: URL): Response | null {
  if (url.searchParams.has('password')) {
    return writeError(400, 'password must not be sent in the URL; use the request body or the X-Paste-Password header');
  }
  return null;
}

/** Form/query flags: true, 1, on, yes. */
export function truthy(s: string): boolean {
  return ['true', '1', 'on', 'yes'].includes(s.trim().toLowerCase());
}

/** toResp plus the one-time passphrase when generated and redactions_count when > 0. */
async function createdResp(p: Paste, pw: PreparedPassword | undefined, redactionsCount = 0): Promise<PasteResp> {
  const r = await toRespWithMedia(p);
  if (pw?.phrase) r.password = pw.phrase;
  if (redactionsCount > 0) r.redactions_count = redactionsCount;
  return r;
}

const createdHeaders = (pw: PreparedPassword | undefined, count: number): Record<string, string> => ({
  ...(count > 0 ? { 'X-Paste-Redactions': String(count) } : {}),
  // A generated passphrase is a one-time secret: never cache or compress it (BREACH).
  ...(pw?.phrase ? { 'Cache-Control': 'no-store' } : {}),
});

class PersistError extends Error {}

/**
 * Go (*Handler).persist: writes the blob, then the metadata row; removes the
 * blob if the insert fails so orphans never leak. Throws the error that
 * writePersistError maps to a status. Non-text bytes go to the object store
 * when one is configured, and the row is only written once the store has
 * acknowledged them (paste#21).
 */
export async function persist(
  event: ApiEvent,
  kind: string,
  filename: string,
  contentType: string,
  language: string,
  expiryMs: number,
  body: Uint8Array | FilePart,
  opts: PersistOpts,
): Promise<Paste> {
  const { store, maxBody } = ctx();
  let pid: string;
  if (opts.slug !== '') {
    const verr = validateSlug(opts.slug);
    if (verr) throw verr;
    // Reject collisions before putBlob: a blob write at an existing id must
    // never be able to touch the live paste's bytes.
    let exists: boolean;
    try {
      exists = store.pasteIdExists(opts.slug);
    } catch (e) {
      throw new PersistError('check slug: ' + errMsg(e), { cause: e });
    }
    if (exists) throw new ConflictError();
    pid = opts.slug;
  } else {
    try {
      pid = newId();
    } catch (e) {
      throw new PersistError('id: ' + errMsg(e), { cause: e });
    }
  }
  // io.LimitReader(body, maxBody+1), then reject (and remove) an
  // over-limit write, as Go did.
  let written;
  try {
    written = body instanceof Uint8Array
      ? await store.writePasteBytes(pid, kind, body.length > maxBody + 1 ? body.subarray(0, maxBody + 1) : body)
      : await store.writePasteBytes(pid, kind, fs.createReadStream(body.path), maxBody + 1);
  } catch (e) {
    throw new PersistError('write blob: ' + errMsg(e), { cause: e });
  }
  if (written.size > maxBody) {
    try { await store.removeBlob(pid, written.ref, written.storage); } catch { /* best effort */ }
    throw new PersistError('body exceeds size limit');
  }
  const identity = event.locals.identity;
  const p: Paste = {
    id: pid,
    kind: kind as PasteKind,
    filename,
    contentType,
    size: written.size,
    blobRef: written.ref,
    storage: written.storage,
    language,
    visibility: normalizeVisibility(opts.visibility),
    ownerId: identity.userId,
    ownerName: identity.username,
    createdAt: undefined as unknown as Date, // set by createPaste (Go: CreatedAt zero → now)
    updatedAt: null,
    expiresAt: expiryMs > 0 ? new Date(Date.now() + expiryMs) : null,
    passwordHash: opts.password?.hash ?? '',
    passwordGenerated: opts.password?.generated ?? false,
    live: opts.encrypted ? false : (opts.live ?? false),
    maxViews: opts.maxViews ?? null,
    viewsUsed: 0,
    encrypted: !!opts.encrypted,
  };
  try {
    store.createPaste(p);
  } catch (e) {
    try { await store.removeBlob(pid, written.ref, written.storage); } catch { /* best effort, like Go */ }
    if (e instanceof ConflictError) throw e;
    throw new PersistError('create metadata: ' + errMsg(e), { cause: e });
  }
  return p;
}

// ---- create ------------------------------------------------------------------

const createReq = goStruct('createReq', 'api.createReq', createPasteJson);

/** POST /api/pastes — JSON, multipart, or raw text by Content-Type. */
export async function create(event: ApiEvent): Promise<Response> {
  const inQuery = passwordInQuery(event.url);
  if (inQuery) return inQuery;
  const idem = parseIdempotencyKey(event.request);
  if (!idem.ok) return idem.res;
  const media = mediaType(event.request.headers.get('content-type'));
  switch (media) {
    case 'application/json': return createJSON(event, idem.key);
    case 'multipart/form-data': return createMultipart(event, event.request.headers.get('content-type'), 'POST /api/pastes', idem.key);
    case 'text/plain':
    case '': return createRawText(event, idem.key);
    default: return writeError(415, 'unsupported Content-Type');
  }
}

async function createJSON(event: ApiEvent, idemKey: string | null): Promise<Response> {
  const { store, maxBody } = ctx();
  const d = await readAndDecodeBody(event.request, maxBody, createReq);
  if (!d.ok) return writeError(400, 'invalid json: ' + d.error);
  const req = createPasteJson.parse(d.value);
  const requestHash = idemKey !== null ? hashRequestParts(['json', headerPassword(event.request) ?? '', d.raw]) : '';
  return withIdempotency({
    store,
    ownerId: event.locals.identity.userId,
    route: 'POST /api/pastes',
    key: idemKey,
    requestHash,
    redactReplayBody: redactGeneratedPasswordBody,
    run: async () => {
      let expiry: number;
      let vis: Visibility;
      let maxViews: number | null;
      try { expiry = createExpiry(req.expires_in); } catch (e) { return writeError(400, errMsg(e)); }
      try { vis = parseVisibility(req.visibility); } catch (e) { return writeError(400, errMsg(e)); }
      try { maxViews = parseMaxViews(req.max_views); } catch (e) { return writeError(400, errMsg(e)); }
      let password: PreparedPassword;
      try {
        password = await preparePassword(req.password || (headerPassword(event.request) ?? ''), req.generate_password);
      } catch (e) {
        return writeError(400, errMsg(e));
      }
      let kind = req.type.toLowerCase();
      if (kind === '') kind = KIND_TEXT;
      const encrypted = req.encrypted === true;
      if (encrypted && kind !== KIND_TEXT) {
        return writeError(400, 'encrypted pastes must be text');
      }
      let data: Buffer;
      if (req.encoding === 'base64') {
        try {
          data = decodeStdBase64(req.content);
        } catch (e) {
          return writeError(400, 'base64 decode: ' + errMsg(e));
        }
      } else {
        data = Buffer.from(req.content, 'utf8');
      }
      if (data.length > maxBody) return writeError(413, 'body exceeds limit');
      const contentType = encrypted ? 'text/plain; charset=utf-8' : await contentTypeFor(req.filename, data, kind);
      let redactionsCount = 0;
      if (ctx().secretRedactionEnabled && !encrypted) {
        const redacted = redactUploadBuffer(data, kind, contentType, req.filename);
        data = redacted.buffer;
        redactionsCount = redacted.redactionsCount;
        if (data.length > maxBody) return writeError(413, 'body exceeds limit');
      }
      try {
        const p = await persist(event, kind, req.filename, contentType, encrypted ? '' : req.language, expiry, data, {
          visibility: vis,
          slug: req.slug,
          password,
          live: encrypted ? false : req.live,
          maxViews,
          encrypted,
        });
        return writeJSON(201, await createdResp(p, password, redactionsCount), createdHeaders(password, redactionsCount));
      } catch (e) {
        return writePersistError(e, event);
      }
    },
  });
}

async function createRawText(event: ApiEvent, idemKey: string | null): Promise<Response> {
  const { store, maxBody } = ctx();
  let rawBody: Buffer;
  try {
    rawBody = await readBody(event.request, maxBody);
  } catch (e) {
    return writeError(400, errMsg(e));
  }
  const requestHash =
    idemKey !== null
      ? hashRequestParts(['text', canonicalQuery(event.url), headerPassword(event.request) ?? '', rawBody])
      : '';
  return withIdempotency({
    store,
    ownerId: event.locals.identity.userId,
    route: 'POST /api/pastes',
    key: idemKey,
    requestHash,
    redactReplayBody: redactGeneratedPasswordBody,
    run: async () => {
      let body = rawBody;
      const q = event.url.searchParams;
      let expiry: number;
      let vis: Visibility;
      let maxViews: number | null;
      try { expiry = createExpiry(q.get('expires_in')); } catch (e) { return writeError(400, errMsg(e)); }
      try { vis = parseVisibility(q.get('visibility') ?? ''); } catch (e) { return writeError(400, errMsg(e)); }
      try { maxViews = parseMaxViews(q.get('max_views')); } catch (e) { return writeError(400, errMsg(e)); }
      const encrypted = truthy(q.get('encrypted') ?? '');
      const lang = encrypted ? '' : (q.get('language') ?? '');
      const filename = q.get('filename') ?? '';
      const slug = q.get('slug') ?? '';
      // Raw text has no body fields to spare: the password rides in the header.
      let password: PreparedPassword;
      try {
        password = await preparePassword(headerPassword(event.request) ?? '', truthy(q.get('generate_password') ?? ''));
      } catch (e) {
        return writeError(400, errMsg(e));
      }
      const contentType = encrypted ? 'text/plain; charset=utf-8' : textContentTypeFor(filename);
      let redactionsCount = 0;
      if (ctx().secretRedactionEnabled && !encrypted) {
        const redacted = redactUploadBuffer(body, KIND_TEXT, contentType, filename);
        body = redacted.buffer;
        redactionsCount = redacted.redactionsCount;
        if (body.length > maxBody) return writeError(413, 'body exceeds limit');
      }
      try {
        const p = await persist(event, KIND_TEXT, filename, contentType, lang, expiry, body, {
          visibility: vis, slug, password, maxViews, encrypted,
        });
        return writeJSON(201, await createdResp(p, password, redactionsCount), createdHeaders(password, redactionsCount));
      } catch (e) {
        return writePersistError(e, event);
      }
    },
  });
}

/**
 * r.ParseMultipartForm with Go's error text for the cases that matter:
 * missing boundary, oversized body.
 */
export async function parseMultipartForm(
  request: Request,
  contentType: string | null,
  limit: number,
): Promise<{ ok: true; form: MultipartForm } | { ok: false; error: string; tooLarge?: boolean }> {
  const media = mediaType(contentType);
  if (media !== 'multipart/form-data' && media !== 'multipart/mixed') {
    return { ok: false, error: 'request Content-Type isn\'t multipart/form-data' };
  }
  const boundary = boundaryOf(contentType);
  if (boundary === '') return { ok: false, error: 'no multipart boundary param in Content-Type' };
  // File parts stream to temp files (see multipart.ts); the caller must
  // form.cleanup(). Body-size failures surface like Go's NextPart errors.
  try {
    const src = request.body ? limitStream(request.body, limit) : emptyIter();
    return { ok: true, form: await parseMultipartStream(src, boundary) };
  } catch (e) {
    if (e instanceof MultipartError) return { ok: false, error: 'multipart: ' + errMsg(e) };
    return { ok: false, error: 'multipart: NextPart: ' + errMsg(e), tooLarge: e instanceof BodyTooLargeError || e instanceof MaxBytesError };
  }
}

async function* emptyIter(): AsyncIterable<Uint8Array> {}

/** http.MaxBytesReader over a stream (hooks also applies the global limit). */
async function* limitStream(body: ReadableStream<Uint8Array>, limit: number): AsyncIterable<Uint8Array> {
  const reader = body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => { /* stream already closed or errored */ });
        throw new BodyTooLargeError();
      }
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

async function createMultipart(
  event: ApiEvent,
  contentType: string | null,
  route: string,
  idemKey: string | null,
): Promise<Response> {
  const { store, maxBody } = ctx();
  const parsed = await parseMultipartForm(event.request, contentType, maxBody);
  if (!parsed.ok) return parsed.tooLarge ? writeError(413, 'body exceeds limit') : writeError(400, 'multipart: ' + parsed.error);
  const form = parsed.form;
  try {
    const requestHash =
      idemKey !== null ? await hashMultipartForm(event.url, form, ['multipart', headerPassword(event.request) ?? '']) : '';
    return await withIdempotency({
      store,
      ownerId: event.locals.identity.userId,
      route,
      key: idemKey,
      requestHash,
      redactReplayBody: redactGeneratedPasswordBody,
      run: () => createFromForm(event, form, maxBody),
    });
  } finally {
    await form.cleanup();
  }
}

async function createFromForm(event: ApiEvent, form: MultipartForm, maxBody: number): Promise<Response> {
  const fv = (k: string) => formValue(event.url, form, k);
  let expiry: number;
  let vis: Visibility;
  let maxViews: number | null;
  try { expiry = createExpiry(fv('expires_in')); } catch (e) { return writeError(400, errMsg(e)); }
  try { vis = parseVisibility(fv('visibility')); } catch (e) { return writeError(400, errMsg(e)); }
  try { maxViews = parseMaxViews(fv('max_views')); } catch (e) { return writeError(400, errMsg(e)); }
  const encrypted = truthy(fv('encrypted'));
  const lang = encrypted ? '' : fv('language');
  const requestedKind = fv('type').toLowerCase();
  // The password field is read from the form body only (formValue would
  // also look at the query string, which create() already refused).
  let password: PreparedPassword;
  try {
    password = await preparePassword(form.values.get('password')?.[0] || (headerPassword(event.request) ?? ''), truthy(fv('generate_password')));
  } catch (e) {
    return writeError(400, errMsg(e));
  }
  const opts: PersistOpts = {
    visibility: vis,
    slug: fv('slug'),
    password,
    live: encrypted ? false : truthy(fv('live')),
    maxViews,
    encrypted,
  };

  const file = form.files.get('file')?.[0];
  if (file) {
    if (encrypted) return writeError(400, 'encrypted pastes must be text');
    if (file.size > maxBody) return writeError(413, 'file exceeds limit');
    // Prefer (1) filename extension, (2) explicit non-generic part
    // Content-Type, (3) magic-number sniff of the first 512 bytes.
    let ct = typeByExtension(goExt(file.filename));
    if (ct === '') {
      const partCT = file.contentType;
      if (partCT !== '' && partCT !== 'application/octet-stream') ct = partCT;
    }
    if (ct === '') ct = await detectContentTypeFromFile(file.path, file.head);
    const kind = requestedKind !== '' ? requestedKind : kindFromContentType(ct);
    let uploadBody: Uint8Array | FilePart = file;
    let redactionsCount = 0;
    if (ctx().secretRedactionEnabled && isTextPayload(kind, ct, file.filename)) {
      const rawBuf = await fs.promises.readFile(file.path);
      const redacted = redactUploadBuffer(rawBuf, kind, ct, file.filename);
      if (redacted.redactionsCount > 0) {
        if (redacted.buffer.length > maxBody) return writeError(413, 'file exceeds limit');
        uploadBody = redacted.buffer;
        redactionsCount = redacted.redactionsCount;
      }
    }
    try {
      const p = await persist(event, kind, file.filename, ct, lang, expiry, uploadBody, opts);
      // "Convert to H.264 when published" (paste#9): an H.264 copy is added as an attachment,
      // next to the original. Never fails the create: a video that plays everywhere is skipped.
      if (fv('convert') === 'h264' && kind === KIND_VIDEO) {
        try {
          app().converter.request(p.id, '');
        } catch {
          /* nothing to convert */
        }
      }
      return writeJSON(201, await createdResp(p, password, redactionsCount), createdHeaders(password, redactionsCount));
    } catch (e) {
      return writePersistError(e, event);
    }
  }

  const content = fv('content');
  if (content !== '') {
    let data: Buffer = Buffer.from(content, 'utf8');
    const filename = fv('filename');
    const ct = encrypted ? 'text/plain; charset=utf-8' : textContentTypeFor(filename);
    let redactionsCount = 0;
    if (ctx().secretRedactionEnabled && !encrypted) {
      const redacted = redactUploadBuffer(data, KIND_TEXT, ct, filename);
      data = redacted.buffer;
      redactionsCount = redacted.redactionsCount;
      if (data.length > maxBody) return writeError(413, 'body exceeds limit');
    }
    try {
      const p = await persist(event, KIND_TEXT, filename, ct, lang, expiry, data, opts);
      return writeJSON(201, await createdResp(p, password, redactionsCount), createdHeaders(password, redactionsCount));
    } catch (e) {
      return writePersistError(e, event);
    }
  }
  return writeError(400, "expected 'file' part or 'content' field");
}

/**
 * POST /api/uploads — Go's "multipart-only alias of create". Go overwrote
 * the Content-Type with a bare "multipart/form-data" (dropping the
 * boundary) before parsing, so every request fails with
 * `multipart: no multipart boundary param in Content-Type`. Kept as-is.
 */
export async function upload(event: ApiEvent): Promise<Response> {
  const inQuery = passwordInQuery(event.url);
  if (inQuery) return inQuery;
  const idem = parseIdempotencyKey(event.request);
  if (!idem.ok) return idem.res;
  return createMultipart(event, 'multipart/form-data', 'POST /api/uploads', idem.key);
}

// ---- read / list / search ----------------------------------------------------

export async function getMeta(event: ApiEvent): Promise<Response> {
  const { store } = ctx();
  const { p, err } = getPaste(store, event.params.id!);
  if (err) return notFoundOrError(err, event);
  if (!canAccessPaste(p!, event.locals.identity.userId)) return writeError(404, 'paste not found');
  const g = await gateRequest(event, p!);
  if (!g.ok) return deniedJSON(g);
  if (p!.maxViews != null) {
    const consumed = store.consumeView(p!.id);
    if (!consumed.allowed) return writeError(404, 'paste not found');
    p!.viewsUsed = p!.maxViews - (consumed.remaining ?? 0);
    const payload = await toRespWithMedia(p!);
    if (consumed.burned) {
      try {
        await store.deletePaste(p!.id);
      } catch (e) {
        if (!(e instanceof NotFoundError)) throw e;
      }
    }
    return writeJSON(200, payload, { 'Cache-Control': 'no-store' });
  }
  return writeJSON(200, await toRespWithMedia(p!));
}

const canAccessPaste = (p: Paste, viewer: string) => canAccess(p, viewer);

export async function list(event: ApiEvent): Promise<Response> {
  const { store } = ctx();
  const q = event.url.searchParams;
  const opts: { ownerId: string; visibility?: Visibility | ''; limit: number; offset: number } = {
    ownerId: event.locals.identity.userId,
    limit: goAtoi(q.get('limit') ?? ''),
    offset: goAtoi(q.get('offset') ?? ''),
  };
  const v = q.get('visibility') ?? '';
  if (v !== '') {
    try { opts.visibility = parseVisibility(v); } catch (e) { return writeError(400, errMsg(e)); }
  }
  // scope=public: public feed without the caller's own; scope=all: every
  // caller can drop the owner filter (back-compat).
  switch (q.get('scope') ?? '') {
    case 'public': opts.ownerId = ''; opts.visibility = 'public'; break;
    case 'all': opts.ownerId = ''; break;
  }
  let out: Paste[];
  try {
    out = store.listPastes(opts);
  } catch (e) {
    return serverError(event, e);
  }
  return writeJSON(200, { pastes: await Promise.all(out.map((p) => toResp(p))) });
}

export async function search(event: ApiEvent): Promise<Response> {
  const { store } = ctx();
  const q = (event.url.searchParams.get('q') ?? '').trim();
  const limit = goAtoi(event.url.searchParams.get('limit') ?? '');
  let pastes: Paste[];
  try {
    pastes = store.searchPastes(q, event.locals.identity.userId, limit);
  } catch (e) {
    return serverError(event, e);
  }
  // Go map[string]any → keys sorted.
  return writeJSON(200, { pastes: await Promise.all(pastes.map((p) => toResp(p))), query: q });
}

// ---- update / delete ---------------------------------------------------------

const updateReq = goStruct('updateReq', 'api.updateReq', updatePasteJson);

/** PATCH /api/pastes/{id} — owner-only partial update. */
export async function update(event: ApiEvent): Promise<Response> {
  const { store, maxBody } = ctx();
  const { p, err } = getPaste(store, event.params.id!);
  if (err && !(err instanceof ExpiredError)) return notFoundOrError(err, event);
  let paste = p!;
  const identity = event.locals.identity;
  if (!canAccess(paste, identity.userId)) return writeError(404, 'paste not found');
  if (err instanceof ExpiredError) return writeError(410, 'paste expired');
  if (paste.ownerId === '' || paste.ownerId !== identity.userId) return writeError(403, 'not your paste');

  const d = await decodeBody(event.request, maxBody, updateReq);
  if (!d.ok) return writeError(400, 'invalid json: ' + d.error);
  const req = updatePasteJson.parse(d.value);
  if (event.url.searchParams.has('password')) return passwordInQuery(event.url)!;

  // Password (paste#13): "x" sets it, "" removes it, generate_password
  // replaces it with a new passphrase returned once. Validated before any
  // write so a bad password never leaves a half-applied update.
  let password: PreparedPassword | null = null;
  const generate = req.generate_password;
  if (req.password !== null || generate) {
    try {
      password = req.password === '' && !generate ? NO_PASSWORD : await preparePassword(req.password ?? '', generate);
    } catch (e) {
      return writeError(400, errMsg(e));
    }
  }

  let visibility: Visibility | undefined;
  if (req.visibility !== null) {
    try { visibility = parseVisibility(req.visibility); } catch (e) { return writeError(400, errMsg(e)); }
  }
  let expiry: number | undefined;
  if (req.expires_in !== null) {
    try { expiry = parseExpiry(req.expires_in); } catch (e) { return writeError(400, errMsg(e)); }
  }
  // Only a text paste's content is text. The edit form sends its (empty) textarea for an image,
  // video or file paste too; writing it would replace the file with zero bytes. Empty means
  // unchanged there, and anything else is refused before any write.
  if (req.content !== null && paste.kind !== KIND_TEXT) {
    if (req.content !== '') return writeError(400, `this paste is a ${paste.kind} file; its content cannot be replaced with text`);
    req.content = null;
  }
  let data: Buffer | null = req.content === null ? null : Buffer.from(req.content, 'utf8');
  let redactionsCount = 0;
  if (data && ctx().secretRedactionEnabled && !paste.encrypted) {
    const filename = req.filename !== null ? req.filename : paste.filename;
    const ct = await contentTypeFor(filename, data, paste.kind);
    const redacted = redactUploadBuffer(data, paste.kind, ct, filename);
    data = redacted.buffer;
    redactionsCount = redacted.redactionsCount;
  }
  let staged: Paste | null = null;
  if (data) {
    if (data.length > maxBody) return writeError(413, 'body exceeds limit');
    staged = { ...paste };
    try {
      await stageContent(store, staged, data);
    } catch (e) {
      return serverError(event, e);
    }
  }
  let committed = false;
  try {
    // Body reads, password hashing and blob staging can all yield. Merge only
    // this request's fields into the current row, then commit without yielding.
    const current = getPaste(store, paste.id);
    if (current.err && !(current.err instanceof ExpiredError)) return notFoundOrError(current.err, event);
    paste = current.p!;
    if (!canAccess(paste, identity.userId)) return writeError(404, 'paste not found');
    if (current.err instanceof ExpiredError) return writeError(410, 'paste expired');
    if (paste.ownerId === '' || paste.ownerId !== identity.userId) return writeError(403, 'not your paste');
    if (staged && paste.kind !== KIND_TEXT) return writeError(400, `this paste is a ${paste.kind} file; its content cannot be replaced with text`);
    if (req.filename !== null) paste.filename = req.filename;
    if (req.language !== null) paste.language = req.language;
    if (visibility !== undefined) paste.visibility = visibility;
    if (expiry !== undefined) paste.expiresAt = expiry > 0 ? new Date(Date.now() + expiry) : null;
    if (staged && data) {
      paste.size = staged.size;
      paste.blobRef = staged.blobRef;
      paste.storage = staged.storage;
      paste.contentType = textContentTypeFor(paste.filename);
    }
    if (req.live !== null) paste.live = req.live;
    paste.updatedAt = new Date();
    await store.updatePaste(paste, staged !== null); // The DB write precedes updatePaste's first await.
    committed = true;
    if (password) {
      store.setPastePassword(paste.id, password.hash, password.generated);
      paste.passwordHash = password.hash;
      paste.passwordGenerated = password.generated;
    }
  } catch (e) {
    return notFoundOrError(e, event);
  } finally {
    if (staged && !committed) {
      try { await store.removeBlob(staged.id, staged.blobRef, staged.storage); } catch { /* best effort */ }
    }
  }
  return writeJSON(200, await createdResp(paste, password ?? undefined, redactionsCount), createdHeaders(password ?? undefined, redactionsCount));
}

/**
 * Writes new bytes for a paste and points the row at them (size, blob, content type).
 * Staged at its own path; live only once updatePaste commits the row, so a reader
 * sees the old content or the new, never a mix. Shared by PATCH and the MCP update_paste tool.
 */
export async function stageContent(store: Store, paste: Paste, data: Buffer): Promise<void> {
  const written = await store.writePasteBytes(paste.id, paste.kind, data);
  paste.size = written.size;
  paste.blobRef = written.ref;
  paste.storage = written.storage;
  paste.contentType = await contentTypeFor(paste.filename, data, paste.kind);
}

/** DELETE /api/pastes/{id}. Owner-only; owner-less pastes deletable by anyone who reaches it. */
export async function del(event: ApiEvent): Promise<Response> {
  const { store } = ctx();
  const pid = event.params.id!;
  const identity = event.locals.identity;
  const { p, err } = getPaste(store, pid);
  if (err && !(err instanceof ExpiredError)) return notFoundOrError(err, event);
  if (!canAccess(p!, identity.userId)) return writeError(404, 'paste not found');
  if (p!.ownerId !== '' && p!.ownerId !== identity.userId) return writeError(403, 'not your paste');
  try {
    await store.deletePaste(pid);
  } catch (e) {
    return notFoundOrError(e, event);
  }
  return status(204);
}

// ---- preview / slug ----------------------------------------------------------

const previewReq = goStruct('previewReq', 'api.previewReq', previewJson);

export async function preview(event: ApiEvent): Promise<Response> {
  const { maxBody } = ctx();
  const d = await decodeBody(event.request, maxBody, previewReq);
  if (!d.ok) return writeError(400, 'invalid json: ' + d.error);
  const req = previewJson.parse(d.value);
  const content = req.content;
  if (Buffer.byteLength(content, 'utf8') > maxBody) return writeError(413, 'body exceeds limit');
  let html: string;
  try {
    html = renderMarkdown(content);
  } catch (e) {
    return serverError(event, e);
  }
  if (req.live && ctx().store.livePagesEnabled() && Buffer.byteLength(content) <= LIVE_CAP) {
    const source = content;
    const parts = wholeDocument(source) ? [{ source, block: -1 }] : markdownLiveForPaste(source, '');
    return writeJSON(200, { html, liveParts: parts.map(p => 'source' in p ? { ...p, document: pageDocument(p.source) } : p) });
  }
  return writeJSON(200, { html });
}

/** HEAD|GET /api/slug/{slug}: 200 free, 400 invalid (X-Slug-Reason), 409 taken, 500 storage error. */
export function slugCheck(event: ApiEvent): Response {
  const { store } = ctx();
  const slug = event.params.slug!;
  const verr = validateSlug(slug);
  if (verr) return status(400, { 'X-Slug-Reason': rawHeaderValue(verr.message) }, event.request.method);
  let exists: boolean;
  try {
    exists = store.pasteIdExists(slug);
  } catch (e) {
    return serverError(event, e);
  }
  return status(exists ? 409 : 200, {}, event.request.method);
}

// ---- base64 --------------------------------------------------------------------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * base64.StdEncoding.DecodeString: padded, strict alphabet, '\r'/'\n'
 * ignored, error text "illegal base64 data at input byte N".
 */
export function decodeStdBase64(s: string): Buffer {
  const out: number[] = [];
  let si = 0;
  const illegal = (n: number) => new Error(`illegal base64 data at input byte ${n}`);
  const skipNL = () => { while (si < s.length && (s[si] === '\n' || s[si] === '\r')) si++; };
  while (true) {
    const dbuf = [0, 0, 0, 0];
    let dlen = 4;
    let j = 0;
    for (; j < 4; j++) {
      skipNL();
      if (si === s.length) {
        if (j === 0) return Buffer.from(out);
        throw illegal(si - j);
      }
      const ch = s[si];
      const at = si;
      si++;
      const v = B64.indexOf(ch);
      if (v >= 0 && ch.length === 1) { dbuf[j] = v; continue; }
      if (ch === '\n' || ch === '\r') { j--; continue; }
      if (ch !== '=') throw illegal(at);
      // Padding.
      switch (j) {
        case 0: case 1: throw illegal(at);
        case 2:
          skipNL();
          if (si === s.length) throw illegal(s.length);
          if (s[si] !== '=') throw illegal(si - 1);
          si++;
      }
      skipNL();
      if (si < s.length) throw illegal(si);
      dlen = j;
      break;
    }
    const val = (dbuf[0] << 18) | (dbuf[1] << 12) | (dbuf[2] << 6) | dbuf[3];
    const b0 = (val >> 16) & 0xff, b1 = (val >> 8) & 0xff, b2 = val & 0xff;
    switch (dlen) {
      case 4: out.push(b0, b1, b2); break;
      case 3: out.push(b0, b1); break;
      case 2: out.push(b0); break;
    }
    if (dlen < 4) return Buffer.from(out);
  }
}
