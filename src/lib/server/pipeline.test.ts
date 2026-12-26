// Port of cmd/server/discovery_test.go (the wiring test) plus the central
// gate table. Drives the REAL hooks pipeline (handleRequest) with the REAL
// +server.ts route modules, like Go drove buildRouter.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isHttpError, isRedirect, type RequestEvent } from '@sveltejs/kit';
import { initApp, type App } from '#lib/server/app.ts';
import { createAPIToken } from '#lib/server/auth/token.ts';
import { fakeCookies, cookieHeaderFrom, makeEvent, withCookies } from '#lib/server/auth/testutil.ts';
import { matchRoute } from './gate';
import { crossSiteForm, drainBody, handleRequest, limitBody, requestId } from './pipeline';
import { MaxBytesError } from './auth/middleware';
import { ZitadelAgents } from './auth/zitadel-agents';
import { checkContract } from '../../../test/helpers';

const TEST_PUBLIC_URL = 'https://paste.example.test';

// ---- a tiny SvelteKit router over the real src/routes/**/+server.ts ----
type Mod = Record<string, (e: RequestEvent) => Response | Promise<Response>>;
// fast-glob skips dot directories unless named explicitly.
const modules = import.meta.glob<Mod>(['/src/routes/**/+server.ts', '/src/routes/.well-known/**/+server.ts']);
const routes = Object.keys(modules).map((file) => {
  const id = file.replace('/src/routes', '').replace(/\/\+server\.ts$/, '') || '/';
  const names: string[] = [];
  const re = id
    .split('/')
    .filter((s) => !/^\(.*\)$/.test(s))
    .map((s) => {
      const rest = /^\[\.\.\.(\w+)\]$/.exec(s);
      if (rest) { names.push(rest[1]); return '(.*)'; }
      const p = /^\[(\w+)(?:=\w+)?\]$/.exec(s);
      if (p) { names.push(p[1]); return '([^/]+)'; }
      return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { file, names, re: new RegExp('^' + (re || '/') + '$') };
});

async function resolve(event: RequestEvent): Promise<Response> {
  const p = decodeURI(event.url.pathname);
  for (const r of routes) {
    const m = r.re.exec(p);
    if (!m) continue;
    r.names.forEach((n, i) => ((event.params as Record<string, string>)[n] = m[i + 1]));
    const mod = await modules[r.file]();
    const h = mod[event.request.method] ?? (event.request.method === 'HEAD' ? mod.GET : undefined) ?? mod.fallback;
    if (!h) return new Response(null, { status: 405 });
    try {
      return await h(event);
    } catch (e) {
      if (isHttpError(e)) return new Response(null, { status: e.status });
      // SvelteKit answers a thrown redirect() from an endpoint like this.
      if (isRedirect(e)) return new Response(null, { status: e.status, headers: { location: e.location } });
      throw e;
    }
  }
  return new Response('page or 404 (not an endpoint)', { status: 404 });
}

async function serve(req: Request): Promise<Response> {
  const ev = makeEvent(req);
  const res = await handleRequest({ event: ev, resolve: (e) => resolve(e) });
  await checkContract(req.method, ev.url.pathname, res.clone()); // paste#61
  return withCookies(res, ev.cookies);
}

const req = (method: string, p: string, init: RequestInit = {}) => new Request(TEST_PUBLIC_URL + p, { method, ...init });

// ---- app per test (Go: authenticatedRouterWithStore) ----
let dir = '';
let a: App;
const savedEnv = { ...process.env };
function boot(oauth: boolean): App {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-wiring-'));
  process.env.SESSION_SECRET = 'k'.repeat(32);
  a = initApp({
    dataDir: dir,
    publicUrl: TEST_PUBLIC_URL,
    gitlabUrl: 'https://gitlab.example.test',
    gitlabClientId: oauth ? 'client-id' : '',
    gitlabClientSecret: oauth ? 'client-secret' : '',
    sessionSecret: 'k'.repeat(32),
    maxBody: 1 << 20,
    allowedUsers: [],
  });
  return a;
}
beforeEach(() => void boot(true));
afterEach(() => {
  try { a.store.close(); } catch { /* already closed */ }
  fs.rmSync(dir, { recursive: true, force: true });
  process.env = { ...savedEnv };
});

const hasRoute = (f: string) => Object.keys(modules).includes(f);
const MCP_READY = hasRoute('/src/routes/mcp/+server.ts') && hasRoute('/src/routes/.well-known/oauth-protected-resource/+server.ts');

describe('discovery_test.go', () => {
  // THE ACCEPTANCE: one credential-less request to /mcp, and from that
  // response alone reach the metadata.
  it.runIf(MCP_READY)('TestColdStartDiscoveryFromFirstRequest', async () => {
    const rec = await serve(req('POST', '/mcp', { body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}' }));
    expect(rec.status).toBe(401);
    const challenge = rec.headers.get('www-authenticate') ?? '';
    expect(challenge, '401 carried no WWW-Authenticate challenge').not.toBe('');
    expect(challenge).not.toContain('invalid_token');
    const m = /resource_metadata="([^"]+)"/.exec(challenge);
    expect(m, `challenge carries no resource_metadata parameter: ${challenge}`).not.toBeNull();
    const metadataURL = m![1];
    expect(metadataURL.startsWith(TEST_PUBLIC_URL)).toBe(true);
    const p = metadataURL.slice(TEST_PUBLIC_URL.length);
    const rec2 = await serve(req('GET', p));
    expect(rec2.status).toBe(200);
    const doc = (await rec2.json()) as { resource: string; authorization_servers: string[] };
    expect(doc.resource).toBe(TEST_PUBLIC_URL + '/mcp');
    expect(doc.authorization_servers?.length ?? 0).toBeGreaterThan(0);
  });

  it('TestRejectedTokenStillReportsInvalidToken', async () => {
    const rec = await serve(req('GET', '/mcp', { headers: { Authorization: 'Bearer definitely-not-a-real-token' } }));
    expect(rec.status).toBe(401);
    const challenge = rec.headers.get('www-authenticate') ?? '';
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain('resource_metadata=');
  });

  it('TestMetadataIsPublicWhileMCPIsNot', async () => {
    const cases: [string, number][] = [
      ['/mcp', 401],
      ['/healthz', 200],
      ['/readyz', 200],
    ];
    if (MCP_READY) cases.unshift(['/.well-known/oauth-protected-resource', 200]);
    for (const [p, want] of cases) {
      expect((await serve(req('GET', p))).status, `GET ${p}`).toBe(want);
    }
  });

  it('TestLivenessStaysUpWhenStorageReadinessFails', async () => {
    a.store.close();
    expect((await serve(req('GET', '/healthz'))).status).toBe(200);
    expect((await serve(req('GET', '/readyz'))).status).toBe(503);
  });
});

describe('health endpoints', () => {
  it('bodies and content types match Go', async () => {
    const h = await serve(req('GET', '/healthz'));
    expect(await h.text()).toBe('ok');
    expect(h.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    a.store.close();
    const r = await serve(req('GET', '/readyz'));
    expect(await r.text()).toBe('storage unavailable\n');
  });
});

describe('GET /healthz/auth (paste-auth#8)', () => {
  const counts = async () => {
    const res = await serve(req('GET', '/healthz/auth'));
    expect(res.status).toBe(200);
    return (await res.json()).counts as Record<string, number>;
  };

  it('is public, uncached and carries only counts', async () => {
    const res = await serve(req('GET', '/healthz/auth'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('set-cookie')).toBeNull();
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['counts', 'revision', 'since']);
    for (const [name, n] of Object.entries(body.counts)) {
      expect(name).toMatch(/^(login|session|password|pending)\.[a-z_.]+$/);
      expect(Number.isInteger(n)).toBe(true);
    }
  });

  it('counts a valid session read, a sign-in start and a sign-out, with no identity', async () => {
    const before = await counts();
    const { userId } = a.store.signInGitLab('https://gitlab.example.test', '42', { username: 'counted-user' });
    const jar = fakeCookies();
    await a.sessions.setCookie(jar, { userId, username: 'counted-user' });
    const cookie = cookieHeaderFrom(jar.setCookieHeaders[0]);
    await serve(req('GET', '/api/me', { headers: { cookie } }));
    await serve(req('GET', '/auth/start'));
    await serve(req('POST', '/auth/logout', { headers: { cookie, origin: TEST_PUBLIC_URL } }));
    await serve(req('GET', '/api/me', { headers: { cookie } }));
    const after = await counts();
    const delta = (n: string) => (after[n] ?? 0) - (before[n] ?? 0);
    expect(delta('session.issued')).toBe(1);
    expect(delta('session.valid')).toBeGreaterThanOrEqual(1);
    expect(delta('login.start')).toBe(1);
    expect(delta('session.revoke.success')).toBe(1);
    expect(delta('session.revoked')).toBe(1);
    const text = JSON.stringify(after);
    expect(text).not.toContain('counted-user');
    expect(text).not.toContain(userId);
  });
});

describe('routes outside /api match openapi.json (paste#61)', () => {
  // serve() checks every answer against src/lib/api/operations.ts.
  async function adminCookie(): Promise<string> {
    const { userId } = a.store.signInGitLab('https://gitlab.example.test', '43', { username: 'mod' });
    a.store.setUserAdmin(userId, true);
    const jar = fakeCookies();
    await a.sessions.setCookie(jar, { userId, username: 'mod' });
    return cookieHeaderFrom(jar.setCookieHeaders[0]);
  }

  it('the old token form target redirects to the account action', async () => {
    const cookie = await adminCookie();
    const res = await serve(req('POST', '/account/tokens', { headers: { cookie, origin: TEST_PUBLIC_URL } }));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('/account?/createToken');
  });

  it('a callback without a login state starts sign-in again', async () => {
    const res = await serve(req('GET', '/auth/callback?code=c&state=s'));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/auth/login');
  });

  it('the moderator form turns live pages off and on', async () => {
    const cookie = await adminCookie();
    const post = (enabled: string) =>
      serve(req('POST', '/moderate/live-pages', {
        method: 'POST',
        headers: { cookie, origin: TEST_PUBLIC_URL, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ enabled }).toString(),
      }));
    let res = await post('false');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/moderate');
    expect(a.store.livePagesEnabled()).toBe(false);
    res = await post('true');
    expect(res.status).toBe(303);
    expect(a.store.livePagesEnabled()).toBe(true);
  });
});

describe('central gate (chi route groups)', () => {
  it('matchRoute table', () => {
    const on = (m: string, p: string) => matchRoute(m, p, true);
    const gateOf = (m: string, p: string, oauth = true) => {
      const r = matchRoute(m, p, oauth);
      return r.kind === 'route' ? r.gate : r.kind;
    };
    // public
    expect(gateOf('GET', '/healthz')).toBe('public');
    expect(gateOf('GET', '/healthz/auth')).toBe('public');
    expect(gateOf('GET', '/.well-known/oauth-protected-resource')).toBe('public');
    expect(gateOf('GET', '/abc123')).toBe('public');
    expect(gateOf('HEAD', '/abc123')).toBe('public');
    expect(gateOf('GET', '/robots.txt')).toBe('public');
    expect(gateOf('HEAD', '/robots.txt')).toBe('public');
    expect(gateOf('GET', '/llms.txt')).toBe('public');
    expect(gateOf('HEAD', '/llms.txt')).toBe('public');
    expect(gateOf('GET', '/abc123/raw')).toBe('public');
    expect(gateOf('GET', '/abc123/files/a.png/dl')).toBe('public');
    expect(gateOf('GET', '/api/me')).toBe('public');
    expect(gateOf('GET', '/api/pastes/abc/rendered')).toBe('public');
    expect(gateOf('GET', '/auth/login')).toBe('public');
    expect(gateOf('HEAD', '/auth/login')).toBe('public');
    expect(gateOf('GET', '/openmode')).toBe('public');
    expect(gateOf('HEAD', '/openmode')).toBe('public');
    expect(gateOf('GET', '/codecs')).toBe('public'); // paste#9: what this browser can play
    expect(gateOf('GET', '/static/app.css')).toBe('public');
    // api
    expect(gateOf('PATCH', '/api/me')).toBe('api');
    expect(gateOf('GET', '/api/pastes/abc')).toBe('api');
    expect(gateOf('GET', '/api/pastes/abc/files')).toBe('api');
    expect(gateOf('HEAD', '/api/slug/my-slug')).toBe('api');
    expect(gateOf('POST', '/mcp')).toBe('api');
    expect(gateOf('DELETE', '/api/tokens/abc')).toBe('api');
    // admin
    expect(gateOf('GET', '/api/admin/users')).toBe('admin');
    expect(gateOf('DELETE', '/api/admin/users/local:x/tokens/h')).toBe('admin');
    // web
    const webPaths = [
      '/', '/mine', '/pastes', '/account', '/agents', '/agents/my.agent_1', '/moderate', '/abc123/edit',
    ];
    for (const p of webPaths) {
      expect(gateOf('GET', p), p).toBe('web');
    }
    for (const p of ['/abc123/edit', '/abc123/delete', '/account/profile', '/account/tokens', '/account/tokens/h/delete']) {
      expect(gateOf('POST', p), p).toBe('web');
    }
    // chi specificity: static beats param
    expect(gateOf('GET', '/agents/raw')).toBe('web'); // not /{id}/raw
    expect(gateOf('GET', '/api/raw')).toBe('public'); // /{id}/raw with id=api
    // 405 before auth, 404 fall-through (static /mine must not fall through to /{id} on HEAD)
    expect(on('HEAD', '/mine')).toEqual({ kind: 'method-not-allowed', allow: ['GET'] });
    expect(on('PUT', '/api/admin/users')).toEqual({ kind: 'method-not-allowed', allow: ['GET', 'POST'] });
    expect(on('DELETE', '/mcp')).toEqual({ kind: 'method-not-allowed', allow: ['POST', 'GET', 'GET', 'HEAD', 'POST'] });
    expect(gateOf('GET', '/auth/logout')).toBe('method-not-allowed');
    expect(gateOf('GET', '/mine/')).toBe('not-found');
    expect(gateOf('GET', '/ab')).toBe('not-found'); // id needs 3+ chars
    expect(gateOf('GET', '/static')).toBe('public'); // chi: /{id:re} with id=static
    expect(gateOf('GET', '/static/')).toBe('public'); // /static/* catch-all
    // /auth/start etc. only exist with OAuth
    expect(gateOf('GET', '/auth/start', true)).toBe('oauth');
    expect(gateOf('GET', '/auth/start', false)).toBe('not-found');
  });

  it('OAuth on: web redirects browsers, api/admin 401, public passes', async () => {
    let res = await serve(req('GET', '/mine?x=1', { headers: { Accept: 'text/html' } }));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/auth/login?redirect=%2Fmine%3Fx%3D1');
    res = await serve(req('POST', '/account/tokens', { body: 'name=x', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }));
    expect(res.status).toBe(401);
    expect((await serve(req('GET', '/api/pastes'))).status).toBe(401);
    expect((await serve(req('GET', '/api/admin/users'))).status).toBe(401);
    expect((await serve(req('GET', '/abc123'))).status).toBe(404); // reached the router, not gated
  });

  it('405 is answered before auth with Allow; unknown methods 405', async () => {
    const res = await serve(req('PUT', '/api/admin/users'));
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET, POST');
    expect(res.headers.get('www-authenticate')).toBeNull();
    expect((await serve(req('PROPFIND', '/anything'))).status).toBe(405);
  });

  it('percent-encoded paths are gated on the path SvelteKit routes on', async () => {
    const res = await serve(req('GET', '/%6Dine', { headers: { Accept: 'text/html' } }));
    expect(res.status).toBe(302);
  });

  it('admin: 403 for non-admin token, passes for admin', async () => {
    a.store.upsertUser({ id: '7', username: 'alice' });
    createAPIToken(a.store, '7', 't', 'tok-alice');
    const auth = { headers: { Authorization: 'Bearer tok-alice' } };
    expect((await serve(req('GET', '/api/admin/users', auth))).status).toBe(403);
    a.store.setUserAdmin('7', true);
    expect((await serve(req('GET', '/api/admin/users', auth))).status).not.toBe(403);
  });

  it('open mode: api/web ungated, admin still gated, /auth/start 404', async () => {
    a.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
    boot(false);
    expect((await serve(req('GET', '/mcp'))).status).not.toBe(401);
    expect((await serve(req('GET', '/mine', { headers: { Accept: 'text/html' } }))).status).not.toBe(302);
    expect((await serve(req('GET', '/api/admin/users'))).status).toBe(401);
    expect((await serve(req('GET', '/auth/start'))).status).toBe(404);
  });
});

describe('body size limit (chi RequestSize)', () => {
  it('reading past maxBody fails with MaxBytesError; within limit passes', async () => {
    const big = new Request('http://x/api/pastes', { method: 'POST', body: 'x'.repeat(11) });
    await expect(limitBody(big, 10).arrayBuffer()).rejects.toBeInstanceOf(MaxBytesError);
    const ok = new Request('http://x/api/pastes', { method: 'POST', body: 'x'.repeat(10) });
    expect((await limitBody(ok, 10).text()).length).toBe(10);
    const get = new Request('http://x/');
    expect(limitBody(get, 10)).toBe(get);
  });

  // SvelteKit's body stream destroys the socket when cancelled, so the handler's error
  // would never reach the client (paste#38).
  function trackedBody(chunks: string[]) {
    let cancelled = false;
    let reads = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        const next = chunks[reads++];
        if (next === undefined) c.close();
        else c.enqueue(new TextEncoder().encode(next));
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    return { body, cancelled: () => cancelled, reads: () => reads };
  }
  const post = (body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}) =>
    new Request('http://x/api/pastes', { method: 'POST', body, headers, duplex: 'half' });

  it('never cancels the source: not past the limit, not when a handler gives up', async () => {
    const over = trackedBody(['x'.repeat(6), 'x'.repeat(6), 'x'.repeat(6)]);
    await expect(limitBody(post(over.body), 10).arrayBuffer()).rejects.toBeInstanceOf(MaxBytesError);
    expect(over.cancelled()).toBe(false);
    expect(over.reads()).toBe(2);

    const quit = trackedBody(['x'.repeat(6), 'x'.repeat(6)]);
    const reader = limitBody(post(quit.body), 10).body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(quit.cancelled()).toBe(false);
  });

  it('a declared length over the limit fails before anything is read', async () => {
    const src = trackedBody(['x'.repeat(6)]);
    await expect(limitBody(post(src.body, { 'content-length': '11' }), 10).arrayBuffer()).rejects.toBeInstanceOf(MaxBytesError);
    expect(src.reads()).toBe(0);
    expect(src.cancelled()).toBe(false);
  });

  it('drains what a request left unread, and only that', async () => {
    const unread = trackedBody(['a', 'b', 'c']);
    await drainBody(limitBody(post(unread.body), 10));
    expect(unread.reads()).toBe(4);
    expect(unread.cancelled()).toBe(false);

    const over = trackedBody(['x'.repeat(11), 'y', 'z']);
    const refused = limitBody(post(over.body), 10);
    await expect(refused.arrayBuffer()).rejects.toBeInstanceOf(MaxBytesError);
    await drainBody(refused);
    expect(over.reads()).toBe(4);

    const read = trackedBody(['a']);
    const done = limitBody(post(read.body), 10);
    await done.text();
    const reads = read.reads();
    await drainBody(done);
    expect(read.reads()).toBe(reads);

    await expect(drainBody(new Request('http://x/'))).resolves.toBeUndefined();
  });

  it('cuts off a client that keeps sending past the drain time', async () => {
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      async pull(c) {
        await new Promise((r) => setTimeout(r, 1));
        c.enqueue(new Uint8Array(1));
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    await drainBody(limitBody(post(endless), 10), 20);
    expect(cancelled).toBe(true);
  });
});


it('browser write checks use presented cookies regardless of resolved session and content type', () => {
  const event = (headers: Record<string, string>, method = 'POST', path = '/api/uploads') => makeEvent(new Request(TEST_PUBLIC_URL + path, { method, headers }));
  const check = (headers: Record<string, string>, method = 'POST', path = '/api/uploads') => crossSiteForm(event(headers, method, path), TEST_PUBLIC_URL);
  expect(check({ cookie: 'paste_session=expired', origin: 'https://evil.example' })?.status).toBe(403);
  expect(check({ cookie: 'paste_session=bogus', origin: 'https://evil.example', 'content-type': 'application/json' }, 'PATCH')?.status).toBe(403);
  expect(check({ cookie: 'paste_session=bogus' })?.status).toBe(403);
  expect(check({ cookie: 'paste_session =bogus', origin: 'https://evil.example' })?.status).toBe(403);
  expect(check({ origin: 'https://evil.example' }, 'POST', '/%61uth/logout')?.status).toBe(403);
  expect(check({ cookie: 'paste_session=bogus', 'sec-fetch-site': 'same-origin' })).toBeNull();
  expect(check({ cookie: 'paste_session=bogus', origin: TEST_PUBLIC_URL })).toBeNull();
  expect(check({ cookie: 'paste_session=bogus', origin: 'https://evil.example' }, 'GET')).toBeNull();
  expect(check({ origin: 'https://evil.example' })).toBeNull(); // non-cookie API client
  expect(check({ origin: 'https://evil.example' }, 'POST', '/auth/logout')?.status).toBe(403);
  expect(check({ authorization: 'Bearer bogus', cookie: 'paste_session=bogus', origin: 'https://evil.example' })).toBeNull();
});

describe('browser write origin and logout integration', () => {
  async function session() {
    a.store.upsertUser({ id: '7', username: 'alice' });
    const jar = fakeCookies();
    await a.sessions.setCookie(jar, { userId: '7', username: 'alice' });
    return cookieHeaderFrom(jar.setCookieHeaders[0]);
  }

  it.each([undefined, 'paste_session=expired', 'paste_session='])('rejects cross-origin logout with cookie %s even without a resolved identity', async (cookie) => {
    const headers = { origin: 'https://evil.example', ...(cookie ? { cookie } : {}) };
    const res = await serve(req('POST', '/auth/logout', { headers }));
    expect(res.status).toBe(403);
  });

  it('rejects cross-origin forms and JSON API writes with a live session', async () => {
    const cookie = await session();
    for (const path of ['/auth/logout', '/account/profile', '/api/pastes']) {
      const res = await serve(req('POST', path, { headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' }));
      expect(res.status, path).toBe(403);
    }
    expect((await serve(req('GET', '/api/pastes', { headers: { cookie } }))).status).toBe(200);
  });

  it('an Authorization header cannot exempt cross-origin logout from the cookie check', async () => {
    const cookie = await session();
    const res = await serve(req('POST', '/auth/logout', { headers: { authorization: 'Bearer bogus', origin: 'https://evil.example', cookie } }));
    expect(res.status).toBe(403);
    expect((await serve(req('GET', '/api/pastes', { headers: { cookie } }))).status).toBe(200);
  });

  it('same-origin logout revokes a copied session', async () => {
    const cookie = await session();
    expect((await serve(req('POST', '/auth/logout', { headers: { cookie, origin: TEST_PUBLIC_URL } }))).status).toBe(302);
    expect((await serve(req('GET', '/api/pastes', { headers: { cookie } }))).status).toBe(401);
  });

  it.each(['/api/preview', '/mcp'])('bearer requests to %s stay exempt, including when a cookie is present', async (path) => {
    const cookie = await session();
    createAPIToken(a.store, '7', 'test', 'tok-alice');
    const ev = makeEvent(req('POST', path, { headers: { authorization: 'Bearer tok-alice', origin: 'https://evil.example', cookie } }));
    const res = await handleRequest({ event: ev, resolve: async () => new Response('reached') });
    expect(res.status).toBe(200);
    expect(ev.locals.identity.source).toBe('token');
  });

  it.each(['Bearer bogus', 'bearer bogus', 'BEARER\tbogus'])('invalid credential %s cannot use a cookie through the origin exemption', async (authorization) => {
    const cookie = await session();
    const res = await serve(req('POST', '/api/preview', { headers: { authorization, origin: 'https://evil.example', cookie } }));
    expect(res.status).toBe(401);
  });
});

describe('Content-Length like net/http', () => {
  it('401/403/405/healthz carry Go content lengths', async () => {
    const r401 = await serve(req('GET', '/api/admin/users'));
    expect(r401.headers.get('content-length')).toBe('13');
    const r405 = await serve(req('PUT', '/api/admin/users'));
    expect(r405.headers.get('content-length')).toBe('0');
    expect((await serve(req('GET', '/healthz'))).headers.get('content-length')).toBe('2');
    a.store.upsertUser({ id: '7', username: 'alice' });
    createAPIToken(a.store, '7', 't', 'tok-alice');
    const r403 = await serve(req('GET', '/api/admin/users', { headers: { Authorization: 'Bearer tok-alice' } }));
    expect(r403.headers.get('content-length')).toBe('26');
  });
});

describe('goHtmlHeaders', () => {
  it('rewrites SvelteKit page headers to Go html/template ones; leaves others alone', async () => {
    const { goHtmlHeaders } = await import('./pipeline');
    const r = goHtmlHeaders(new Response('<p>x</p>', { status: 404, headers: { 'Content-Type': 'text/html', ETag: '"abc"', 'Content-Length': '8' } }));
    expect(r.status).toBe(404);
    expect(r.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(r.headers.get('etag')).toBeNull();
    expect(r.headers.get('content-length')).toBeNull();
    expect(await r.text()).toBe('<p>x</p>');
    const redirect = new Response(null, { status: 302, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': '0' } });
    expect(goHtmlHeaders(redirect)).toBe(redirect);
  });
});

describe('goFormRequest (no-JS form POSTs behave like Go for any client)', () => {
  it('forces Accept: text/html and turns non-form bodies into an empty form, only on web POST routes', async () => {
    const { goFormRequest } = await import('./pipeline');
    let ev = makeEvent(req('POST', '/account/tokens', { body: '{"a":1}', headers: { 'Content-Type': 'application/json', Accept: '*/*' } }));
    goFormRequest(ev, true);
    expect(ev.request.headers.get('accept')).toBe('text/html');
    expect(ev.request.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(await ev.request.text()).toBe('');

    ev = makeEvent(req('POST', '/abc123/edit', { body: 'content=hi', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }));
    goFormRequest(ev, true);
    expect(ev.request.headers.get('accept')).toBe('text/html');
    expect((await ev.request.formData()).get('content')).toBe('hi');

    const api = req('POST', '/api/pastes', { body: '{}', headers: { 'Content-Type': 'application/json' } });
    ev = makeEvent(api);
    goFormRequest(ev, true);
    expect(ev.request).toBe(api);
  });
});

describe('compression through the pipeline (paste#25, #28)', () => {
  // A signed-in page carrying a synthetic token, served for any path, so the
  // gate and the compression hook see exactly what a real request would.
  const page = '<!doctype html><p>' + 'filler '.repeat(400) + '<code>synthetic-reveal-token</code></p>';
  async function served(p: string, routeId: string | null) {
    const { userId } = a.store.signInGitLab('https://gitlab.example.test', '42', { username: 'alice' });
    const jar = fakeCookies();
    await a.sessions.setCookie(jar, { userId, username: 'alice' });
    const cookie = cookieHeaderFrom(jar.setCookieHeaders[0]);
    const ev = makeEvent(req('GET', p, { headers: { cookie, 'accept-encoding': 'gzip, br' } }));
    (ev.route as { id: string | null }).id = routeId;
    return handleRequest({ event: ev, resolve: async () => new Response(page, { headers: { 'content-type': 'text/html' } }) });
  }
  it.each([
    ['/account', '/account'],
    ['/%61ccount', '/account'],
    ['/account/', '/account'],
    ['/%61ccount/', '/account'],
    ['/agents', '/agents'],
    ['/%61gents', '/agents'],
    ['/agents/bot', '/agents/[name]'],
  ])('leaves %s (route %s) uncompressed', async (p, routeId) => {
    const res = await served(p, routeId);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(await res.text()).toContain('synthetic-reveal-token');
  });
  it('leaves an encoded secret path alone even when no route id is known', async () => {
    expect((await served('/%61ccount', null)).headers.get('content-encoding')).toBeNull();
  });
  it('compresses an ordinary page', async () => {
    expect((await served('/abcdEFGH', '/[id=pasteid]')).headers.get('content-encoding')).toBe('br');
  });
});

describe('Server-Timing (paste#26)', () => {
  it('reports app and compress durations, and keeps the response', async () => {
    const res = await serve(req('GET', '/healthz'));
    expect(res.headers.get('server-timing')).toMatch(/^app;dur=\d+\.\d, compress;dur=\d+\.\d$/);
    expect(res.status).toBe(200);
  });
  it('adds none to an error response, so a 404 tells nothing by its timing', async () => {
    const res = await serve(req('GET', '/api/pastes/zzzzzzzz'));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.headers.get('server-timing')).toBeNull();
  });
});

describe('security audit regressions: localized reroute, requestId, and secret paths', () => {
  it('gates localized /en/* and encoded localized paths identically to unprefixed routes', async () => {
    // Admin routes (always gated, even when localized or percent-encoded)
    expect((await serve(req('GET', '/en/api/admin/users'))).status).toBe(401);
    expect((await serve(req('GET', '/en/%61pi/admin/users'))).status).toBe(401);
    expect((await serve(req('POST', '/en/api/admin/users', { body: '{"username":"x","is_admin":true}', headers: { 'Content-Type': 'application/json' } }))).status).toBe(401);
    expect((await serve(req('POST', '/en/moderate/live-pages', { body: 'enabled=false', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }))).status).toBe(401);

    // Non-admin bearer token gets 403 on localized admin routes
    a.store.upsertUser({ id: '7', username: 'alice' });
    createAPIToken(a.store, '7', 't', 'tok-alice');
    const auth = { headers: { Authorization: 'Bearer tok-alice' } };
    expect((await serve(req('GET', '/en/api/admin/users', auth))).status).toBe(403);
    expect((await serve(req('POST', '/en/moderate/live-pages', { headers: { ...auth.headers, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'enabled=false' }))).status).toBe(403);

    // API & MCP routes
    expect((await serve(req('GET', '/en/api/pastes'))).status).toBe(401);
    expect((await serve(req('POST', '/en/mcp', { body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' }))).status).toBe(401);

    // Web routes redirect unauthenticated browsers when OAuth is enabled
    for (const p of ['/en', '/en/', '/en/mine', '/en/account', '/en/agents']) {
      const res = await serve(req('GET', p, { headers: { Accept: 'text/html' } }));
      expect(res.status, p).toBe(302);
      expect(res.headers.get('location'), p).toMatch(/^\/auth\/login\?redirect=/);
    }

    // Localized logout enforces CSRF origin check
    expect(crossSiteForm(makeEvent(req('POST', '/en/auth/logout', { headers: { origin: 'https://evil.example' } })), TEST_PUBLIC_URL)?.status).toBe(403);
  });

  it('leaves localized /en/account and /en/agents uncompressed even when routeId is null', async () => {
    const { userId } = a.store.signInGitLab('https://gitlab.example.test', '42', { username: 'alice' });
    const jar = fakeCookies();
    await a.sessions.setCookie(jar, { userId, username: 'alice' });
    const cookie = cookieHeaderFrom(jar.setCookieHeaders[0]);
    const page = '<!doctype html><p>' + 'filler '.repeat(400) + '<code>synthetic-reveal-token</code></p>';
    for (const p of ['/en/account', '/en/agents', '/en/%61ccount']) {
      const ev = makeEvent(req('GET', p, { headers: { cookie, 'accept-encoding': 'gzip, br' } }));
      (ev.route as { id: string | null }).id = null;
      const res = await handleRequest({ event: ev, resolve: async () => new Response(page, { headers: { 'content-type': 'text/html' } }) });
      expect(res.status, p).toBe(200);
      expect(res.headers.get('content-encoding'), p).toBeNull();
    }
  });

  it('strips set-cookie on percent-encoded and localized /{id}/page routes', async () => {
    for (const p of ['/abc123/%70age', '/en/abc123/page', '/en/abc123/%70age']) {
      const ev = makeEvent(req('GET', p));
      const res = await handleRequest({
        event: ev,
        resolve: async () => new Response('<!doctype html><html></html>', { headers: { 'content-type': 'text/html', 'set-cookie': 'synthetic=bad' } }),
      });
      expect(res.headers.get('set-cookie'), p).toBeNull();
    }
  });

  it('sanitizes incoming x-request-id headers', () => {
    expect(requestId(req('GET', '/healthz', { headers: { 'x-request-id': 'req-abc_123.4/5:6' } }))).toBe('req-abc_123.4/5:6');
    for (const bad of ['has space', 'bad"quote', 'a'.repeat(129), '<script>']) {
      const got = requestId(req('GET', '/healthz', { headers: { 'x-request-id': bad } }));
      expect(got).not.toBe(bad);
      expect(got).toMatch(/^[A-Za-z0-9._:/-]{1,128}$/);
    }
  });
});

describe('agent sign-in with Zitadel (apps-gitops#816)', () => {
  const post = () => serve(req('POST', '/auth/zitadel/agent-session', { headers: { Authorization: 'Bearer not-a-token' } }));
  it('is a 404 until agents are listed, then checks the token itself', async () => {
    expect((await post()).status).toBe(404);
    a.zitadelAgents = new ZitadelAgents({
      config: { zitadel: { ...a.config.zitadel, issuer: 'https://zitadel.example.test', projectId: '9', agents: new Map([['7', 'local:bot']]) } },
      store: a.store, sessions: a.sessions,
    });
    const refused = await post();
    expect([refused.status, await refused.text()]).toEqual([401, 'authentication_required\n']);
  });
});
