// Test rig for the REST routes (Go tests: newTestHandler / newTestHandlerAs /
// routerOn / newAdminTestRig). Builds RequestEvent-shaped objects and
// dispatches them to the real +server.ts exports by a small route table that
// mirrors SvelteKit's file routes, optionally through the real hooks
// pipeline (identity injection + central gate) for the admin tests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RequestEvent } from '@sveltejs/kit';
import { afterEach } from 'vitest';
import { initApp, type App } from '#lib/server/app.ts';
import type { ObjectStore } from '#lib/server/storage/index.ts';
import type { Probe } from '#lib/server/storage/store.ts';
import { anonymous, type Identity } from '#lib/server/auth/identity.ts';
import { matchPasteid as pasteIdMatch } from '../src/params';
import { findOperation, isContent, isRedirect } from '../src/lib/api/operations';
import { z } from 'zod';
import { apiError } from '../src/lib/api/paste-schema';

import * as pastes from '../src/routes/api/pastes/+server';
import * as uploads from '../src/routes/api/uploads/+server';
import * as pasteById from '../src/routes/api/pastes/[id]/+server';
import * as pasteFiles from '../src/routes/api/pastes/[id]/files/+server';
import * as pasteFileByName from '../src/routes/api/pastes/[id]/files/[name]/+server';
import * as pasteConvert from '../src/routes/api/pastes/[id]/convert/+server';
import * as convertFormats from '../src/routes/api/convert/formats/+server';
import * as convertJob from '../src/routes/api/convert/jobs/[jobId]/+server';
import * as convertQueue from '../src/routes/api/convert/queue/+server';
import * as rendered from '../src/routes/api/pastes/[id]/rendered/+server';
import * as search from '../src/routes/api/search/+server';
import * as slug from '../src/routes/api/slug/[slug]/+server';
import * as preview from '../src/routes/api/preview/+server';
import * as tokens from '../src/routes/api/tokens/+server';
import * as tokenByHash from '../src/routes/api/tokens/[hash]/+server';
import * as me from '../src/routes/api/me/+server';
import * as adminUsers from '../src/routes/api/admin/users/+server';
import * as adminTokens from '../src/routes/api/admin/users/[user_id]/tokens/+server';
import * as adminTokenByHash from '../src/routes/api/admin/users/[user_id]/tokens/[hash]/+server';
import * as adminDeactivate from '../src/routes/api/admin/users/[user_id]/deactivate/+server';
import * as adminReactivate from '../src/routes/api/admin/users/[user_id]/reactivate/+server';
import * as provisionAgents from '../src/routes/api/provision/agents/+server';
import * as livePage from '../src/routes/[id=pasteid]/page/+server';
import * as liveSetting from '../src/routes/moderate/live-pages/+server';
import * as raw from '../src/routes/[id=pasteid]/raw/+server';
import * as dl from '../src/routes/[id=pasteid]/dl/+server';
import * as fileServe from '../src/routes/[id=pasteid]/files/[name]/+server';
import * as fileRaw from '../src/routes/[id=pasteid]/files/[name]/raw/+server';
import * as fileDl from '../src/routes/[id=pasteid]/files/[name]/dl/+server';

import * as mcp from '../src/routes/mcp/+server';

type Mod = Record<string, unknown>;
const ROUTES: [string, Mod][] = [
  ['/mcp', mcp],
  ['/api/pastes', pastes],
  ['/api/uploads', uploads],
  ['/api/pastes/[id]', pasteById],
  ['/api/pastes/[id]/files', pasteFiles],
  ['/api/pastes/[id]/files/[name]', pasteFileByName],
  ['/api/pastes/[id]/convert', pasteConvert],
  ['/api/convert/formats', convertFormats],
  ['/api/convert/jobs/[jobId]', convertJob],
  ['/api/convert/queue', convertQueue],
  ['/api/pastes/[id]/rendered', rendered],
  ['/api/search', search],
  ['/api/slug/[slug]', slug],
  ['/api/preview', preview],
  ['/api/tokens', tokens],
  ['/api/tokens/[hash]', tokenByHash],
  ['/api/me', me],
  ['/api/admin/users', adminUsers],
  ['/api/admin/users/[user_id]/tokens', adminTokens],
  ['/api/admin/users/[user_id]/tokens/[hash]', adminTokenByHash],
  ['/api/admin/users/[user_id]/deactivate', adminDeactivate],
  ['/api/admin/users/[user_id]/reactivate', adminReactivate],
  ['/api/provision/agents', provisionAgents],
  ['/[id=pasteid]/raw', raw],
  ['/[id=pasteid]/page', livePage],
  ['/moderate/live-pages', liveSetting],
  ['/[id=pasteid]/dl', dl],
  ['/[id=pasteid]/files/[name]', fileServe],
  ['/[id=pasteid]/files/[name]/raw', fileRaw],
  ['/[id=pasteid]/files/[name]/dl', fileDl],
];

/** Resolve a path like SvelteKit would among the API routes: static segments beat params. */
function resolveRoute(pathname: string): { mod: Mod; params: Record<string, string> } | null {
  const parts = pathname.slice(1).split('/');
  let best: { mod: Mod; params: Record<string, string>; score: number[] } | null = null;
  for (const [pattern, mod] of ROUTES) {
    const segs = pattern.slice(1).split('/');
    if (segs.length !== parts.length) continue;
    const params: Record<string, string> = {};
    const score: number[] = [];
    let ok = true;
    for (let i = 0; i < segs.length && ok; i++) {
      const m = /^\[([A-Za-z_]+)(?:=([a-z]+))?\]$/.exec(segs[i]);
      const part = decodeURIComponent(parts[i]);
      if (!m) {
        ok = segs[i] === parts[i];
        score.push(0);
        continue;
      }
      if (m[2] === 'pasteid' && !pasteIdMatch(part)) ok = false;
      if (part === '') ok = false;
      params[m[1]] = part;
      score.push(m[2] ? 1 : 2);
    }
    if (!ok) continue;
    if (!best || score.join() < best.score.join()) best = { mod, params, score };
  }
  return best;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {
      /* ignore */
    }
  }
});

/** Fresh app over a temp data dir (Go: storage.Open(t.TempDir()) + Handler{PublicURL:"http://test.local", MaxBody: 10<<20}). */
export function newTestApp(overrides: Record<string, unknown> = {}, opts: { objects?: ObjectStore | null; writeToObjects?: boolean; probe?: Probe | null } = {}): App {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-api-'));
  const a = initApp({
    dataDir: dir,
    publicUrl: 'http://test.local',
    maxBody: 10 << 20,
    gitlabClientId: '',
    gitlabClientSecret: '',
    sessionSecret: 'test-secret-must-be-at-least-32-bytes',
    ...overrides,
  }, { probe: null, ...opts }); // no ffprobe unless a test asks for one (paste#9)
  cleanups.push(() => {
    a.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return a;
}

export const ident = (userId: string, username: string): Identity => ({
  ...anonymous(),
  userId,
  username,
  source: 'session',
});
export const ALICE_U1 = ident('u1', 'alice');

export interface ReqInit {
  body?: string | Uint8Array | null;
  headers?: Record<string, string>;
  identity?: Identity;
}

export function makeRequest(method: string, pathAndQuery: string, init: ReqInit = {}): Request {
  const body = init.body ?? null;
  return new Request('http://test.local' + pathAndQuery, {
    method,
    headers: init.headers,
    body: body === null || method === 'GET' || method === 'HEAD' ? undefined : (body as BodyInit),
  });
}

function makeEvent(request: Request, params: Record<string, string>, identity: Identity): RequestEvent {
  const url = new URL(request.url);
  return {
    request,
    url,
    params,
    locals: { identity, requestId: 'test' },
    cookies: { get: () => undefined, getAll: () => [] },
    route: { id: null },
    getClientAddress: () => '127.0.0.1',
    platform: undefined,
    setHeaders: () => {},
    isDataRequest: false,
    isSubRequest: false,
    fetch,
  } as unknown as RequestEvent;
}

/** Route to the handler and check its answer against the contract. */
async function dispatch(event: RequestEvent): Promise<Response> {
  const res = await route(event);
  await checkContract(event.request.method, event.url.pathname, res.clone());
  return res;
}

async function route(event: RequestEvent): Promise<Response> {
  const r = resolveRoute(event.url.pathname);
  if (!r) return new Response('Not Found', { status: 404 });
  (event as { params: Record<string, string> }).params = r.params;
  const method = event.request.method;
  const h = (r.mod[method] ?? r.mod.fallback) as ((e: RequestEvent) => Response | Promise<Response>) | undefined;
  if (!h) return new Response(null, { status: 405 });
  return h(event);
}

/**
 * Every response from an operation in src/lib/api/operations.ts must match
 * it (paste#61): a success status it lists with that body, or an error status
 * whose JSON body is {"error": "..."}. A test that gets anything else fails,
 * so openapi.json cannot drift from what the server does.
 */
export async function checkContract(method: string, pathname: string, res: Response): Promise<void> {
  const op = findOperation(method, pathname);
  if (!op) return;
  const where = `${op.id} (${method} ${pathname}) → ${res.status}`;
  const text = await res.text();
  const isJSON = (res.headers.get('content-type') ?? '').startsWith('application/json');
  if (res.status < 400) {
    if (!Object.hasOwn(op.responses, res.status)) throw new Error(`contract: ${where} is not a listed status`);
    const spec = op.responses[res.status];
    if (spec === null) {
      if (text !== '') throw new Error(`contract: ${where} must have an empty body`);
      return;
    }
    if (isRedirect(spec)) {
      if (!res.headers.get('location')) throw new Error(`contract: ${where} must have a Location header`);
      return;
    }
    if (isContent(spec)) {
      const type = res.headers.get('content-type') ?? '';
      if (spec.media !== '*/*' && !type.startsWith(spec.media)) throw new Error(`contract: ${where} must be ${spec.media}, got ${type}`);
      return;
    }
    if (!isJSON) throw new Error(`contract: ${where} must be JSON`);
    const r = z.safeParse(spec, JSON.parse(text));
    if (!r.success) throw new Error(`contract: ${where} body does not match: ${r.error.message}`);
    return;
  }
  if (isJSON) {
    const r = apiError.safeParse(JSON.parse(text));
    if (!r.success) throw new Error(`contract: ${where} error body does not match: ${r.error.message}`);
  }
}

/** Call a route directly with an injected identity (Go: chi router + WithIdentity middleware). */
export async function call(method: string, pathAndQuery: string, init: ReqInit = {}): Promise<Response> {
  const req = makeRequest(method, pathAndQuery, init);
  return dispatch(makeEvent(req, {}, init.identity ?? anonymous()));
}

/**
 * Call through the real request pipeline (hooks.server.ts handle): identity
 * from bearer/session, body limit, central gate, then the route
 * (Go: Inject + RequireAuthAPI + RequireAdmin chain).
 */
export async function callPipeline(method: string, pathAndQuery: string, init: ReqInit = {}): Promise<Response> {
  const { handle } = await import('../src/hooks.server');
  const req = makeRequest(method, pathAndQuery, init);
  const event = makeEvent(req, {}, anonymous());
  const res = await handle({ event, resolve: (e: RequestEvent) => route(e) } as Parameters<typeof handle>[0]);
  // Checked after the pipeline, so a mismatch fails the test instead of becoming a 500.
  await checkContract(method, event.url.pathname, res.clone());
  return res;
}

export async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
  return JSON.parse(await res.text()) as T;
}

export function jsonInit(v: unknown, identity?: Identity): ReqInit {
  return { body: JSON.stringify(v), headers: { 'Content-Type': 'application/json' }, identity };
}

/** Go mime/multipart Writer output: CreateFormFile + WriteField. */
export function multipartBody(
  parts: ({ name: string; value: string } | { name: string; filename: string; data: Uint8Array; contentType?: string })[],
): { body: Buffer; contentType: string } {
  const boundary = 'b' + Math.random().toString(16).slice(2).padEnd(28, '0');
  const chunks: Buffer[] = [];
  for (const p of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if ('filename' in p) {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\n`));
      chunks.push(Buffer.from(`Content-Type: ${p.contentType ?? 'application/octet-stream'}\r\n\r\n`));
      chunks.push(Buffer.from(p.data));
    } else {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${p.name}"\r\n\r\n${p.value}`));
    }
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}
