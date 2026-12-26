// SPA-view support endpoints (Go: internal/api/view.go), both
// public-or-authed: GET /api/me and GET /api/pastes/{id}/rendered.
import { serverError } from './errors';
import type { Me } from '#lib/api/paste-schema.ts';
import { authenticated, type Identity } from '#lib/server/auth/identity.ts';
import { NotFoundError, ExpiredError, canAccess, isMarkdown, validateAttachmentName } from '#lib/server/storage/index.ts';
import { markdownForPaste } from '#lib/server/render.ts';
import { ctx, type ApiEvent } from './api';
import { writeError, writeJSON } from './http';
import { deniedJSON, gateRequest } from './protect';

/** Mirrors the web view's on-page render cap: 5 MiB. */
export const RENDER_CAP = 5 << 20;

export type MeResp = Me;

/** Go meResp with omitempty. */
export function meResp(u: { username: string; name: string; email: string; avatarUrl: string; isAdmin: boolean } | null): MeResp {
  if (!u) return { authenticated: false };
  const r: MeResp = { authenticated: true };
  if (u.username) r.username = u.username;
  if (u.name) r.name = u.name;
  if (u.email) r.email = u.email;
  if (u.avatarUrl) r.avatar_url = u.avatarUrl;
  if (u.isAdmin) r.is_admin = true;
  return r;
}

export function me(event: ApiEvent): Response {
  const id: Identity = event.locals.identity;
  return writeJSON(200, meResp(authenticated(id) ? id : null));
}

export async function rendered(event: ApiEvent): Promise<Response> {
  const { store } = ctx();
  const pid = event.params.id!;
  let p;
  try {
    p = store.getPaste(pid);
  } catch (e) {
    if (e instanceof NotFoundError || e instanceof ExpiredError) return writeError(404, 'paste not found');
    return serverError(event, e);
  }
  if (!canAccess(p, event.locals.identity.userId)) return writeError(404, 'paste not found');
  const g = await gateRequest(event, p);
  if (!g.ok) return deniedJSON(g);
  if (!isMarkdown(p)) return writeError(400, 'not a markdown paste');
  let body: Buffer;
  try {
    body = await store.readPasteHead(p, RENDER_CAP);
  } catch (e) {
    if (e instanceof NotFoundError) return writeError(404, 'paste not found');
    return serverError(event, e, 503);
  }
  // Same attachment map the HTML view hands the renderer.
  const attsByName: Record<string, string> = {};
  try {
    for (const a of store.listAttachments(pid)) attsByName[a.name] = a.contentType;
  } catch { /* Go ignores the error */ }
  let html: string;
  try {
    html = markdownForPaste(body.toString('utf8'), p.id, attsByName, (name) => validateAttachmentName(name) === null);
  } catch (e) {
    return serverError(event, e);
  }
  const noindex = p.visibility !== 'public' || p.maxViews != null || p.encrypted;
  return writeJSON(200, { html }, noindex ? { 'X-Robots-Tag': 'noindex, nofollow' } : {});
}
