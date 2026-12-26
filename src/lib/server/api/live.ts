import { app } from '#lib/server/app.ts';
import { hasScope } from '#lib/server/auth/identity.ts';
import { ExpiredError, NotFoundError, canAccess, isMarkdown } from '#lib/server/storage/index.ts';
import { passwordGate } from '#lib/server/password.ts';
import { LIVE_CAP, wholeDocument } from '#lib/live.ts';
import { liveDocuments } from '#lib/server/render.ts';
import { PAGE_CSP, pageDocument } from '#lib/server/live-document.ts';
import { serverError } from './errors';
import { httpNotFound } from './http';
import { deniedText } from './protect';
import type { ApiEvent } from './api';

export async function servePage(event: ApiEvent): Promise<Response> {
  const { store, sessions } = app();
  let p;
  try { p = store.getPaste(event.params.id!); } catch (e) {
    if (e instanceof NotFoundError || e instanceof ExpiredError) return httpNotFound();
    return serverError(event, e);
  }
  const identity = event.locals.identity;
  if (!canAccess(p, identity.userId) || (!hasScope(identity, 'read') && p.visibility === 'private')) return httpNotFound();
  // Same browser gate as the view, including unlock-cookie and owner/admin bypass.
  const g = await passwordGate(p, { identity, secret: sessions.secret, request: event.request, offered: null, client: '' });
  if (!g.ok) return deniedText(g);
  if (!store.livePagesEnabled() || !p.live || p.kind !== 'text' || p.size > LIVE_CAP) return httpNotFound();
  let body;
  try { body = (await store.readPasteHead(p, LIVE_CAP + 1)).toString('utf8'); } catch (e) {
    if (e instanceof NotFoundError) return httpNotFound();
    return serverError(event, e, 503);
  }
  const block = event.url.searchParams.get('block');
  if (block !== null) {
    if (!isMarkdown(p) || !/^(0|[1-9][0-9]*)$/.test(block)) return httpNotFound();
    body = liveDocuments(body)[Number(block)] ?? '';
  }
  if (!wholeDocument(body)) return httpNotFound();
  return new Response(event.request.method === 'HEAD' ? null : pageDocument(body), { headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': PAGE_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    ...(p.visibility !== 'public' ? { 'X-Robots-Tag': 'noindex, nofollow' } : {}),
  } });
}
