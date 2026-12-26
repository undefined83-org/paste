// Go: web.Handler.view — GET /{id}. Public-or-authed: per-paste
// visibility is enforced here (private → the same 404 as missing).
// Markdown renders by default; ?render=raw|source shows the <pre> view.
// A password-protected paste then needs its unlock cookie (or the owner /
// an admin); anyone else gets the password card (paste#13).
// View-limited pastes show a bot-safe reveal gate on GET without consuming a
// view and atomically consume/burn on POST ?/reveal (paste#40).
import { error, redirect } from '@sveltejs/kit';
import { hasScope, type Identity } from '#lib/server/auth/identity.ts';
import { app } from '#lib/server/app.ts';
import {
  ExpiredError,
  NotFoundError,
  canAccess,
  isMarkdown,
  validateAttachmentName,
  viewsRemaining,
  type Attachment,
  type Paste,
} from '#lib/server/storage/index.ts';
import { LIVE_CAP, wholeDocument, type LivePart } from '#lib/live.ts';
import { markdownLiveForPaste, markdownForPaste, type VideoCopy } from '#lib/server/render.ts';
import { pageMedia, type PageMedia } from '#lib/server/media.ts';
import { pasteMeta, PROTECTED_TITLE, type PageMeta } from '#lib/server/meta.ts';
import { lazyImages } from '#lib/lazyImages.ts';
import { notFound, passwordCard } from '#lib/server/web.ts';
import { isProtected, passwordGate } from '#lib/server/password.ts';
import {
  ago,
  countLines,
  downloadExt,
  extractTOC,
  humanBytes,
  humanExpires,
  publicHost,
  readingTime,
  type TocItem,
} from '#lib/format.ts';
import type { Actions, PageServerLoad } from './$types';

const RENDER_CAP = 5 << 20; // cap on-page render to 5 MiB

export interface BurnGate {
  id: string;
  shortHost: string;
  remaining: number;
  maxViews: number;
}

export interface BurnState {
  burned: boolean;
  remaining: number;
  maxViews: number;
}

interface ViewAttachment {
  pasteId: string;
  name: string;
  contentType: string;
  size: number;
  media?: PageMedia | null;
  copy?: string;
}

export interface PasteViewData {
  burnGate?: undefined;
  meta: PageMeta;
  liveParts: LivePart[];
  live: boolean;
  canEnableLive: boolean;
  paste: {
    id: string;
    kind: Paste['kind'];
    filename: string;
    contentType: string;
    language: string;
    visibility: Paste['visibility'];
    ownerName: string;
    createdAt: Date;
    expiresAt: Date | null;
  };
  body: string;
  rendered: string;
  isMarkdown: boolean;
  renderedView: boolean;
  sizeHuman: string;
  publishedAgo: string;
  expiresHuman: string;
  canDelete: boolean;
  canEdit: boolean;
  protected: boolean;
  passwordGenerated: boolean;
  shortLink: string;
  shortHost: string;
  downloadExt: string;
  lineCount: number;
  readingTime: string;
  toc: TocItem[] | null;
  attachments: ViewAttachment[];
  media?: PageMedia | null;
  copy?: string | null;
  attachmentsTot: string;
  encrypted?: boolean;
  burnState?: BurnState;
  inlineImageSrc?: string;
}

export interface BurnGatePageData {
  burnGate: BurnGate;
  meta: PageMeta;
}

async function buildPasteView(
  p: Paste,
  identity: Identity,
  url: URL,
  opts: { burnState?: BurnState; inlineImage?: boolean } = {},
): Promise<PasteViewData> {
  const { store, config } = app();
  const authed = identity.userId !== '';
  const now = Date.now();
  let attachments: Attachment[] = [];
  let attachmentsTot = '';
  try {
    attachments = store.listAttachments(p.id);
    attachmentsTot = humanBytes(attachments.reduce((n, a) => n + a.size, 0));
  } catch {
    // Non-fatal: the page renders without the attachment block.
  }

  // H.264 copies of videos many browsers cannot play (paste#9): the copy's attachment name by
  // source ('' = the paste's own video), for the current version and only once it exists.
  const copyOf: Record<string, string> = {};
  if (p.kind === 'video' || attachments.some((a) => a.contentType.startsWith('video/'))) {
    try {
      const names = new Set(attachments.map((a) => a.name));
      const refs: Record<string, string> = Object.fromEntries(attachments.map((a) => [a.name, a.blobRef]));
      refs[''] = p.blobRef;
      for (const c of store.listConversions(p.id)) {
        if (c.status === 'done' && names.has(c.outName) && refs[c.name] === c.blobRef) copyOf[c.name] = c.outName;
      }
    } catch {
      // Non-fatal: videos play without their copies.
    }
  }

  const md = isMarkdown(p);
  let body = '';
  let lineCount = 0;
  let reading = '';
  let rendered = '';
  let renderedView = false;
  let toc: TocItem[] | null = null;
  let liveParts: LivePart[] = [];
  const liveAvailable =
    !p.encrypted &&
    p.kind === 'text' &&
    (!!p.live || (identity.userId !== '' && p.ownerId === identity.userId)) &&
    store.livePagesEnabled();
  if (p.kind === 'text') {
    try {
      const b = await store.readPasteHead(p, RENDER_CAP);
      body = b.toString('utf8');
      if (!p.encrypted) {
        lineCount = countLines(b);
        reading = readingTime(b);
      }
      const rq = url.searchParams.get('render');
      if (md && rq !== 'raw' && rq !== 'source') {
        const attsByName: Record<string, string> = {};
        for (const a of attachments) attsByName[a.name] = a.contentType;
        const copies: Record<string, VideoCopy> = {};
        for (const a of attachments) {
          if (copyOf[a.name]) {
            copies[a.name] = {
              name: copyOf[a.name],
              type: pageMedia(store.getMedia(p.id, a.name, a.blobRef), a.contentType)?.contentType,
            };
          }
        }
        try {
          const allowAtt = (n: string) => validateAttachmentName(n) === null;
          rendered = lazyImages(markdownForPaste(body, p.id, attsByName, allowAtt, copies));
          if (liveAvailable && p.size <= LIVE_CAP && (p.live || p.ownerId === identity.userId)) {
            liveParts = markdownLiveForPaste(body, p.id, attsByName, copies);
            if (!liveParts.some((part) => 'source' in part)) liveParts = [];
          }
          renderedView = true;
          toc = extractTOC(rendered);
        } catch {
          // Best-effort: a render error falls back to the raw view.
        }
      }
    } catch {
      // Blob unreadable: Go leaves Body empty and renders the page anyway.
    }
  }

  if (!p.encrypted && p.kind === 'text' && (wholeDocument(body) || (p.live && p.size > LIVE_CAP))) {
    if (liveAvailable) liveParts = [{ source: body, block: -1 }];
    renderedView = false;
  }

  let inlineImageSrc: string | undefined;
  if (opts.inlineImage && p.kind === 'image' && p.size <= RENDER_CAP) {
    try {
      const imgBuf = await store.readPasteHead(p, RENDER_CAP);
      const mime = p.contentType || 'application/octet-stream';
      inlineImageSrc = `data:${mime};base64,${imgBuf.toString('base64')}`;
    } catch {
      // Fall back to /raw when unreadable.
    }
  }

  const meta = pasteMeta(p, {
    publicUrl: config.publicUrl,
    protected: isProtected(p),
    markdown: md,
    body,
    attachments,
  });

  const burned = !!opts.burnState?.burned;
  return {
    meta,
    liveParts,
    live: !!p.live && liveAvailable,
    canEnableLive: !burned && liveAvailable && !p.live && p.ownerId !== '' && p.ownerId === identity.userId,
    paste: {
      id: p.id,
      kind: p.kind,
      filename: p.filename,
      contentType: p.contentType,
      language: p.language,
      visibility: p.visibility,
      ownerName: p.ownerName,
      createdAt: p.createdAt,
      expiresAt: p.expiresAt,
    },
    // The raw body is only shown on the <pre> / E2EE path; skip shipping it twice.
    body: renderedView ? '' : body,
    rendered,
    isMarkdown: md,
    renderedView,
    sizeHuman: humanBytes(p.size),
    publishedAgo: ago(now - p.createdAt.getTime()),
    expiresHuman: humanExpires(p.expiresAt, now),
    canDelete: !burned && authed && (p.ownerId === '' || p.ownerId === identity.userId),
    canEdit: !burned && !p.encrypted && authed && p.ownerId !== '' && p.ownerId === identity.userId,
    // Password state for the owner's key marker and Password menu (paste#13).
    protected: isProtected(p),
    passwordGenerated: isProtected(p) && p.passwordGenerated,
    shortLink: config.publicUrl + '/' + p.id,
    shortHost: publicHost(config.publicUrl),
    downloadExt: downloadExt(p),
    lineCount,
    readingTime: reading,
    toc,
    attachments: attachments.map((a) => ({
      pasteId: a.pasteId,
      name: a.name,
      contentType: a.contentType,
      size: a.size,
      ...(a.contentType.startsWith('video/')
        ? { media: pageMedia(store.getMedia(a.pasteId, a.name, a.blobRef), a.contentType) }
        : {}),
      ...(copyOf[a.name] ? { copy: `/${a.pasteId}/files/${copyOf[a.name]}` } : {}),
    })),
    ...(p.kind === 'video'
      ? {
          media: pageMedia(store.getMedia(p.id, '', p.blobRef), p.contentType),
          copy: copyOf[''] ? `/${p.id}/files/${copyOf['']}` : null,
        }
      : {}),
    attachmentsTot,
    ...(p.encrypted ? { encrypted: true } : {}),
    ...(opts.burnState ? { burnState: opts.burnState } : {}),
    ...(inlineImageSrc ? { inlineImageSrc } : {}),
  };
}

async function resolveAccessiblePaste(
  locals: App.Locals,
  pasteId: string,
  request: Request,
): Promise<Paste> {
  const { store, sessions } = app();
  let p: Paste;
  try {
    p = store.getPaste(pasteId);
  } catch (e) {
    if (
      e instanceof ExpiredError &&
      (!canAccess(e.paste, locals.identity.userId) ||
        (!hasScope(locals.identity, 'read') && e.paste.visibility === 'private'))
    ) {
      error(404, 'Paste not found, deleted, or expired.');
    }
    notFound(e, locals);
  }
  const identity = locals.identity;
  if (!canAccess(p, identity.userId) || (!hasScope(identity, 'read') && p.visibility === 'private')) {
    error(404, 'Paste not found, deleted, or expired.');
  }
  // After the visibility check, so an inaccessible paste stays the plain 404.
  const gate = await passwordGate(p, {
    identity,
    secret: sessions.secret,
    request,
    offered: null,
    client: '',
  });
  if (!gate.ok) passwordCard(locals, p.id);
  return p;
}

export const load: PageServerLoad = async ({
  locals,
  params,
  url,
  request,
  setHeaders,
}): Promise<PasteViewData | BurnGatePageData> => {
  if (locals.revealedPaste) {
    setHeaders?.({ 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store' });
    return locals.revealedPaste as unknown as PasteViewData;
  }
  const p = await resolveAccessiblePaste(locals, params.id, request);
  if (p.maxViews != null) {
    const remaining = viewsRemaining(p) ?? 0;
    if (remaining <= 0) error(404, 'Paste not found, deleted, or expired.');
    const { config } = app();
    setHeaders?.({ 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store' });
    return {
      burnGate: {
        id: p.id,
        shortHost: publicHost(config.publicUrl),
        remaining,
        maxViews: p.maxViews,
      },
      meta: {
        title: PROTECTED_TITLE,
        description: '',
        image: '',
        url: config.publicUrl + '/' + p.id,
      },
    };
  }
  if (p.visibility !== 'public' || p.encrypted) {
    setHeaders?.({ 'X-Robots-Tag': 'noindex, nofollow' });
  }
  return buildPasteView(p, locals.identity, url);
};

export const actions: Actions = {
  reveal: async ({ locals, params, url, request, setHeaders }) => {
    const { store } = app();
    const p = await resolveAccessiblePaste(locals, params.id, request);
    if (p.maxViews == null) redirect(303, '/' + p.id);
    const consumed = store.consumeView(p.id);
    if (!consumed.allowed) error(404, 'Paste not found, deleted, or expired.');
    const remaining = consumed.remaining ?? 0;
    const revealed = await buildPasteView(p, locals.identity, url, {
      burnState: { burned: consumed.burned, remaining, maxViews: p.maxViews },
      inlineImage: true,
    });
    if (consumed.burned) {
      try {
        await store.deletePaste(p.id);
      } catch (e) {
        if (!(e instanceof NotFoundError)) throw e;
      }
    }
    locals.revealedPaste = revealed as unknown as Record<string, unknown>;
    setHeaders?.({ 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store' });
    return { revealed };
  },
};
