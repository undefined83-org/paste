// The password gate (paste#13) as the REST handlers and blob-serve routes
// use it. Call only after canAccess passed: an inaccessible paste keeps its
// plain 404, a protected one the caller may see answers 401 (or 429) with a
// body that names nothing about the paste.
import type { RequestEvent } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import { clientKey, gateMessage, headerPassword, passwordGate, type GateResult } from '#lib/server/password.ts';
import type { Paste } from '#lib/server/storage/index.ts';
import { writeError } from './http';

export type GateEvent = Pick<RequestEvent, 'request' | 'locals'> & Partial<Pick<RequestEvent, 'getClientAddress'>>;

/** Run the gate for a REST read: X-Paste-Password header, unlock cookie, owner/admin bypass. */
export function gateRequest(event: GateEvent, p: Paste): Promise<GateResult> {
  const identity = event.locals.identity;
  return passwordGate(p, {
    identity,
    secret: app().sessions.secret,
    request: event.request,
    offered: headerPassword(event.request),
    client: clientKey(identity, event.getClientAddress?.bind(event)),
  });
}

const CHALLENGE = 'Paste-Password realm="paste", header="X-Paste-Password"';

/** JSON refusal: {"error": "password required" | "invalid password" | "too many …"}. */
export function deniedJSON(r: Exclude<GateResult, { ok: true }>): Response {
  if (r.status === 429) return writeError(429, gateMessage(r), { 'Retry-After': String(r.retryAfter), 'Cache-Control': 'no-store' });
  return writeError(401, gateMessage(r), { 'WWW-Authenticate': CHALLENGE, 'Cache-Control': 'no-store' });
}

/** Plain-text refusal for the blob-serve routes (/{id}/raw, /dl, /files/…). */
export function deniedText(r: Exclude<GateResult, { ok: true }>): Response {
  const body = gateMessage(r) + '\n';
  const headers: Record<string, string> = {
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
  };
  if (r.status === 429) headers['Retry-After'] = String(r.retryAfter);
  else headers['WWW-Authenticate'] = CHALLENGE;
  return new Response(body, { status: r.status, headers });
}
