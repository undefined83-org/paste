// Go: web.Handler.editForm (GET /{id}/edit) and editSubmit (POST, the
// no-JS path; app.js prefers PATCH /api/pastes/{id}).
import { error, isHttpError, redirect } from '@sveltejs/kit';
import { textContentTypeFor } from '#lib/server/api/api.ts';
import { hasScope } from '#lib/server/auth/identity.ts';
import { app } from '#lib/server/app.ts';
import { ExpiredError, canAccess, type Paste, type Visibility } from '#lib/server/storage/index.ts';
import { notFound, readForm, webServerError } from '#lib/server/web.ts';
import { conversionResp } from '#lib/server/convert.ts';
import { mayNotPlayEverywhere, pageMedia } from '#lib/server/media.ts';
import { humanBytes } from '#lib/format.ts';
import { redactSecrets } from '#lib/server/secret-redaction.ts';
import type { Actions, PageServerLoad } from './$types';

const BODY_CAP = 5 << 20;

export const load: PageServerLoad = async ({ locals, params }) => {
  const { store } = app();
  let p: Paste;
  try {
    p = store.getPaste(params.id);
  } catch (e) {
    if (
      e instanceof ExpiredError &&
      (!canAccess(e.paste, locals.identity.userId) || (!hasScope(locals.identity, 'read') && e.paste.visibility === 'private'))
    ) {
      error(404, 'Paste not found, deleted, or expired.');
    }
    notFound(e, locals);
  }
  const uid = locals.identity.userId;
  // Owner-only; a non-owner gets the same 404 as a missing paste.
  if (
    (!hasScope(locals.identity, 'read') && p.visibility === 'private') ||
    !canAccess(p, uid) ||
    p.ownerId === '' ||
    p.ownerId !== uid
  ) {
    error(404, 'Paste not found, deleted, or expired.');
  }
  let body = '';
  if (p.kind === 'text') {
    try {
      body = (await store.readPasteHead(p, BODY_CAP)).toString('utf8');
    } catch {
      /* Go leaves the body empty */
    }
  }
  return {
    paste: { id: p.id, filename: p.filename, language: p.language, visibility: p.visibility, expiresAt: p.expiresAt, updatedAt: p.updatedAt, live: !!p.live },
    body,
    livePagesEnabled: store.livePagesEnabled(),
    videos: videosOf(p),
  };
};

/**
 * The paste's videos for the edit form (paste#9): its own (name '') and its video attachments,
 * each with the format warning and where its H.264 copy stands. The copies themselves are
 * listed without a warning.
 */
function videosOf(p: Paste) {
  const { store, config } = app();
  const convs = store.listConversions(p.id);
  const copies = new Set(convs.filter((c) => c.status === 'done').map((c) => c.outName));
  const item = (name: string, display: string, size: number, ref: string, mime: string) => {
    const facts = store.getMedia(p.id, name, ref);
    const label = mayNotPlayEverywhere(facts);
    const type = pageMedia(facts, mime)?.contentType;
    const c = convs.find((x) => x.name === name && x.blobRef === ref) ?? null;
    return {
      name, display, size: humanBytes(size), label,
      check: label ? `/codecs?${type ? `type=${encodeURIComponent(type)}&` : ''}label=${encodeURIComponent(label)}` : '/codecs',
      conversion: c ? conversionResp(c, config.publicUrl) : null,
    };
  };
  const out = [];
  if (p.kind === 'video') out.push(item('', p.filename || p.id, p.size, p.blobRef, p.contentType));
  for (const a of store.listAttachments(p.id)) {
    if (a.contentType.startsWith('video/') && !copies.has(a.name)) out.push(item(a.name, a.name, a.size, a.blobRef, a.contentType));
  }
  return out;
}

/** Go: parseExpiryWeb. null = invalid. */
function parseExpiryWeb(s: string): number | null {
  switch (s) {
    case '1h':
      return 3600_000;
    case '1d':
      return 24 * 3600_000;
    case '7d':
      return 7 * 24 * 3600_000;
    case '30d':
      return 30 * 24 * 3600_000;
    case 'permanent':
    case '':
      return 0;
  }
  return null;
}

export const actions: Actions = {
  default: async ({ locals, params, request, url }) => {
    const { store } = app();
    const ownedPaste = (): Paste => {
      let current: Paste;
      try {
        current = store.getPaste(params.id);
      } catch (e) {
        if (
          e instanceof ExpiredError &&
          (!canAccess(e.paste, locals.identity.userId) || (!hasScope(locals.identity, 'read') && e.paste.visibility === 'private'))
        ) {
          error(404, 'Paste not found, deleted, or expired.');
        }
        notFound(e, locals);
      }
      if (!canAccess(current, locals.identity.userId)) error(404, 'Paste not found, deleted, or expired.');
      if (current.ownerId === '' || current.ownerId !== locals.identity.userId) error(403, 'Not your paste.');
      return current;
    };
    let p = ownedPaste();
    const body = await readForm(request);
    // Go r.Form merges the POST body with the query string (body first).
    const has = (k: string) => body.has(k) || url.searchParams.has(k);
    const val = (k: string) => {
      const b = body.get(k);
      if (b !== null) return typeof b === 'string' ? b : '';
      return url.searchParams.get(k) ?? '';
    };
    let content = has('content') ? val('content') : null;
    // The form's empty textarea must not replace an image, video or file.
    if (content !== null && p.kind !== 'text' && content !== '') error(400, `This paste is a ${p.kind} file; its content cannot be replaced with text.`);
    if (content !== null && p.kind === 'text' && !p.encrypted && app().config.secretRedactionEnabled) {
      content = redactSecrets(content).text;
      if (Buffer.byteLength(content, 'utf8') > app().config.maxBody) error(413, 'body exceeds limit');
    }
    let staged: Paste | null = null;
    if (content !== null && p.kind === 'text') {
      const copy = { ...p };
      try {
        const written = await store.writePasteBytes(copy.id, copy.kind, content);
        copy.size = written.size;
        copy.blobRef = written.ref;
        copy.storage = written.storage;
        staged = copy;
      } catch (e) {
        webServerError(locals, e);
      }
    }
    let committed = false;
    try {
      // Form parsing and blob staging yield. Merge into the current row,
      // and reach updatePaste's synchronous DB write without another await.
      p = ownedPaste();
      if (content !== null && p.kind !== 'text' && (staged || content !== '')) {
        error(400, `This paste is a ${p.kind} file; its content cannot be replaced with text.`);
      }
      if (store.livePagesEnabled() && has('live_present')) p.live = has('live');
      if (has('filename')) p.filename = val('filename');
      if (has('language')) p.language = val('language');
      const v = val('visibility');
      if (v === 'public' || v === 'unlisted' || v === 'private') p.visibility = v as Visibility;
      const exp = val('expires_in');
      if (exp !== '') {
        const d = parseExpiryWeb(exp);
        if (d !== null) p.expiresAt = d > 0 ? new Date(Date.now() + d) : null;
      }
      if (staged) {
        p.size = staged.size;
        p.blobRef = staged.blobRef;
        p.storage = staged.storage;
        p.contentType = textContentTypeFor(p.filename);
      }
      p.updatedAt = new Date();
      await store.updatePaste(p, staged !== null);
      committed = true;
    } catch (e) {
      if (isHttpError(e)) throw e;
      notFound(e, locals);
    } finally {
      if (staged && !committed) {
        try { await store.removeBlob(staged.id, staged.blobRef, staged.storage); } catch { /* best effort */ }
      }
    }
    redirect(302, '/' + p.id);
  },
};
