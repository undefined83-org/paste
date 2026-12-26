// Public-or-authed blob serve routes (Go: internal/api/raw.go MountPublic):
//   GET /{id}/raw, /{id}/dl, /{id}/files/{name}, /{id}/files/{name}/raw,
//   /{id}/files/{name}/dl
// Per-paste gating via canAccess; a denial is the same 404 as "doesn't
// exist" so private pastes never leak. A password-protected paste the
// caller may see then needs its unlock cookie, X-Paste-Password, or an
// owner/admin identity: otherwise 401 (429 once guesses run out), with a
// body that says nothing about the paste (paste#13).
//
// Range (paste#21): a single `Range: bytes=…` is answered 206 with
// Content-Range, an unsatisfiable one 416; Accept-Ranges: bytes is always
// sent. The checks above run first and unchanged, so a range request gets
// no further than a full one. Bytes stream from whichever backend the row
// names (data directory or object store), never buffered whole.
//
// HEAD (paste#11) answers exactly as GET would -- status, length, type,
// validators, the same access and password checks -- without opening the bytes.
//
// Conditional GET (paste#26): both routes send an ETag and answer a matching
// If-None-Match with 304 and no body, after the same checks. An attachment's
// ETag is its SHA-256; a paste's names its current version (blob, size, last
// edit), and the paste is revalidated on every view (private, no-cache), so an
// edit, a deletion or a change of visibility is never served from a cache.
//
// Active content (paste#44): a stored document must not run on Paste's origin,
// so anything but media and PDF is served in a CSP sandbox with an opaque origin.
import path from 'node:path';
import { create as createContentDisposition } from 'content-disposition';
import { fresh } from 'fresh';
import { serverError } from './errors';
import { KIND_FILE, NotFoundError, ExpiredError, canAccess, readAllStream } from '#lib/server/storage/index.ts';
import { ctx, type ApiEvent } from './api';
import { httpError, httpNotFound, rawHeaderValue } from './http';
import { deniedText, gateRequest } from './protect';
import { decideRange, rangeHeaders } from './range';

/**
 * The validator of a paste's current bytes. blobRef names the version (a new one on every
 * edit); a legacy paste with none is versioned by its last edit.
 */
export function pasteEtag(p: { id: string; blobRef: string; size: number; updatedAt: Date | null }): string {
  // blobRef is "<id>.<first 16 hex of the bytes' sha256>" (store.ts newBlobRef).
  return `"${p.blobRef || `${p.id}.v${p.updatedAt?.getTime() ?? 0}`}.${p.size}"`;
}

/**
 * Well-formed media and PDF: the types a browser never runs as script, and PDF will not
 * open in a sandbox. Uploaders choose this value and browsers read odd ones generously
 * (`text/xsl`, a comma list, junk after the type), so everything else is sandboxed. That
 * costs nothing on a page-less type. No `+` here: an image/x+xml parses as XML.
 */
export function isPassiveContent(contentType: string): boolean {
  return /^(?:application\/pdf|(?:image|video|audio)\/[a-z0-9.-]+)\s*(?:;[^,]*)?$/i.test(contentType.trim());
}

/** Pages keep their script, but lose Paste's origin, its API and form posts. */
function sandboxActive(headers: Record<string, string>) {
  if (!isPassiveContent(headers['Content-Type'])) headers['Content-Security-Policy'] = 'sandbox allow-scripts';
}

/**
 * 304 for a matching conditional GET/HEAD (evaluated before Range per RFC 9110 §13.2.2):
 * the validators, no body. A 304 refreshes the stored headers, so the sandbox goes too:
 * a copy cached before paste#44 would otherwise keep running on Paste's origin for as long
 * as the bytes don't change.
 */
function notModified(request: Request, etag: string, headers: Record<string, string>): Response | null {
  const isFresh = fresh(
    { 'if-none-match': request.headers.get('if-none-match') },
    { getHeader: (k) => (k === 'etag' ? etag : undefined) },
  );
  if (!isFresh) return null;
  const out: Record<string, string> = { ETag: etag, 'Cache-Control': headers['Cache-Control'] };
  const csp = headers['Content-Security-Policy'];
  if (csp) out['Content-Security-Policy'] = csp;
  return new Response(null, { status: 304, headers: out });
}

/** Strip path components (POSIX and Windows) and ASCII control chars for Content-Disposition. */
export function sanitizeFilename(s: string): string {
  const cleaned = s.replace(/[\x00-\x1f\x7f]/g, '');
  const base = path.posix.basename(cleaned.replaceAll('\\', '/'));
  return base === '' || base === '.' || base === '..' ? 'paste' : base;
}

/**
 * Missing bytes stay the 404 they always were. Anything else (the object
 * store unreachable, say) is a 503 with a generic body; the detail goes to
 * the log, not the client.
 */
function openFailed(e: unknown, event: ApiEvent): Response {
  if (e instanceof NotFoundError) return httpNotFound();
  return serverError(event, e, 503);
}

/** /raw names only types a browser cannot run; everything else is served as plain text. */
function keepsTypeOnRaw(contentType: string): boolean {
  return isPassiveContent(contentType) || /^application\/octet-stream\s*(?:;[^,]*)?$/i.test(contentType.trim());
}

export function serveRaw(download: boolean) {
  return async (event: ApiEvent): Promise<Response> => {
    const { store } = ctx();
    const pid = event.params.id!;
    let p;
    try {
      p = store.getPaste(pid);
    } catch (e) {
      if (e instanceof NotFoundError || e instanceof ExpiredError) return httpNotFound();
      return serverError(event, e);
    }
    if (!canAccess(p, event.locals.identity.userId)) return httpNotFound();
    if (p.maxViews != null && (p.viewsUsed ?? 0) >= p.maxViews) return httpNotFound();
    const g = await gateRequest(event, p);
    if (!g.ok) return deniedText(g);
    const headers: Record<string, string> = {
      'Content-Type': rawHeaderValue(p.contentType || 'application/octet-stream'),
    };
    if (download) {
      headers['Content-Disposition'] = createContentDisposition(sanitizeFilename(p.filename || p.id), {
        type: 'attachment',
      });
    } else if (p.kind === KIND_FILE) {
      headers['Content-Disposition'] = 'inline';
    }
    headers['X-Content-Type-Options'] = 'nosniff';
    if (p.visibility !== 'public' || p.maxViews != null || p.encrypted) {
      headers['X-Robots-Tag'] = 'noindex, nofollow';
    }
    sandboxActive(headers);
    if (!download && !keepsTypeOnRaw(headers['Content-Type'])) {
      headers['Content-Type'] = 'text/plain; charset=utf-8';
      headers['Content-Security-Policy'] = 'sandbox';
    }
    const etag = pasteEtag(p);
    headers.ETag = etag;
    const isBurn = p.maxViews != null;
    headers['Cache-Control'] = isBurn ? 'no-store' : 'private, no-cache';
    if (!isBurn) {
      const unchanged = notModified(event.request, etag, headers);
      if (unchanged) return unchanged;
    }
    const d = decideRange(event.request.headers.get('range'), p.size, event.request.headers.get('if-range'), etag);
    const status = rangeHeaders(d, p.size, headers);
    if (d.kind === 'unsatisfiable') return new Response(null, { status, headers: unsatisfiableHeaders(headers) });
    if (event.request.method === 'HEAD') return new Response(null, { status, headers });
    let burned = false;
    if (isBurn) {
      const consumed = store.consumeView(p.id);
      if (!consumed.allowed) return httpNotFound();
      burned = consumed.burned;
    }
    let body;
    try {
      body = await store.openPasteContent(p, d.kind === 'partial' ? d.range : undefined);
    } catch (e) {
      return openFailed(e, event);
    }
    if (burned) {
      let bytes: Buffer;
      try {
        bytes = await readAllStream(body);
      } catch (e) {
        return openFailed(e, event);
      }
      try {
        await store.deletePaste(p.id);
      } catch (e) {
        if (!(e instanceof NotFoundError)) throw e;
      }
      return new Response(new Uint8Array(bytes), { status, headers });
    }
    return new Response(body, { status, headers });
  };
}

export function serveAttachment(download: boolean) {
  return async (event: ApiEvent): Promise<Response> => {
    const { store } = ctx();
    const pid = event.params.id!;
    const name = event.params.name!;
    let p;
    try {
      p = store.getPaste(pid);
    } catch (e) {
      if (e instanceof NotFoundError || e instanceof ExpiredError) return httpNotFound();
      return serverError(event, e);
    }
    if (!canAccess(p, event.locals.identity.userId)) return httpNotFound();
    const g = await gateRequest(event, p);
    if (!g.ok) return deniedText(g);
    let opened;
    try {
      opened = store.openAttachmentContent(pid, name);
    } catch (e) {
      if (e instanceof NotFoundError) return httpNotFound();
      return serverError(event, e);
    }
    const a = opened.attachment;
    // Content-addressable per (paste_id, name) → SHA-256.
    const etag = `"${a.sha256}"`;
    const headers: Record<string, string> = {
      'Content-Type': rawHeaderValue(a.contentType || 'application/octet-stream'),
      'X-Content-Type-Options': 'nosniff',
      ETag: etag,
      'Cache-Control': 'private, max-age=3600',
    };
    if (download) {
      headers['Content-Disposition'] = createContentDisposition(sanitizeFilename(a.name), { type: 'attachment' });
    }
    if (p.visibility !== 'public') headers['X-Robots-Tag'] = 'noindex, nofollow';
    sandboxActive(headers);
    const unchanged = notModified(event.request, etag, headers);
    if (unchanged) return unchanged;
    const d = decideRange(event.request.headers.get('range'), a.size, event.request.headers.get('if-range'), etag);
    const status = rangeHeaders(d, a.size, headers);
    if (d.kind === 'unsatisfiable') return new Response(null, { status, headers: unsatisfiableHeaders(headers) });
    if (event.request.method === 'HEAD') return new Response(null, { status, headers });
    let body;
    try {
      body = await opened.open(d.kind === 'partial' ? d.range : undefined);
    } catch (e) {
      return openFailed(e, event);
    }
    return new Response(body, { status, headers });
  };
}

/** A 416 describes the range, not the entity: no type or disposition. */
function unsatisfiableHeaders(h: Record<string, string>): Record<string, string> {
  const out = { ...h };
  delete out['Content-Type'];
  delete out['Content-Disposition'];
  return out;
}
