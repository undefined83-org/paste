// Behaviour of internal/auth/middleware.go (Go had no middleware_test.go;
// the challenge assertions mirror cmd/server/discovery_test.go).
import { describe, expect, it } from 'vitest';
import { newStore } from '#lib/server/storage/testutil.ts';
import { Middleware, MaxBytesError, requestURI } from './middleware';
import { SessionStore } from './session';
import { createAPIToken, hashToken } from './token';
import { cookieHeaderFrom, fakeCookies, makeEvent } from './testutil';

async function sessionValue(sessions: SessionStore, data: Parameters<SessionStore['setCookie']>[1]) {
  const jar = fakeCookies();
  await sessions.setCookie(jar, data);
  return cookieHeaderFrom(jar.setCookieHeaders[0]).slice('paste_session='.length);
}

const RM = 'https://paste.example.test/.well-known/oauth-protected-resource';

function setup(oauthEnabled = true) {
  const store = newStore();
  const sessions = new SessionStore(store, 'k'.repeat(32), false);
  const mw = new Middleware({ store, sessions, oauthEnabled, resourceMetadataUrl: RM });
  store.upsertUser({ id: '7', username: 'alice', email: 'a@x', name: 'Alice', avatarUrl: '' });
  createAPIToken(store, '7', 'laptop', 'tok-alice');
  return { store, sessions, mw };
}

async function event(mw: Middleware, url: string, init: RequestInit = {}) {
  const ev = makeEvent(new Request(url, init));
  ev.locals.identity = await mw.identityFromRequest(ev.request, ev.cookies);
  return ev;
}

describe('challenge', () => {
  it('no credentials: realm + resource_metadata, no invalid_token', async () => {
    const { mw } = setup();
    expect(mw.challenge(new Request('http://x/mcp'))).toBe(`Bearer realm="paste", resource_metadata="${RM}"`);
  });
  it('presented bearer: invalid_token', async () => {
    const { mw } = setup();
    const r = new Request('http://x/mcp', { headers: { Authorization: 'Bearer nope' } });
    expect(mw.challenge(r)).toBe(`Bearer realm="paste", error="invalid_token", resource_metadata="${RM}"`);
  });
  it('blank bearer or other scheme is not a presented credential; empty metadata url omitted', async () => {
    const { store, sessions } = setup();
    const mw = new Middleware({ store, sessions, oauthEnabled: true, resourceMetadataUrl: '' });
    expect(mw.challenge(new Request('http://x/', { headers: { Authorization: 'Bearer   ' } }))).toBe('Bearer realm="paste"');
    expect(mw.challenge(new Request('http://x/', { headers: { Authorization: 'Basic abc' } }))).toBe('Bearer realm="paste"');
  });
});

describe('identityFromRequest', () => {
  it('bearer token resolves the user with is_admin from the row', async () => {
    const { mw, store } = setup();
    store.setUserAdmin('7', true);
    const id = await mw.identityFromRequest(new Request('http://x/', { headers: { Authorization: 'Bearer  tok-alice ' } }));
    expect(id).toEqual({ userId: '7', username: 'alice', email: 'a@x', name: 'Alice', avatarUrl: '', isAdmin: true, source: 'token', tokenScopes: ['read', 'write'], tokenExpiresAt: store.listTokens('7')[0].expiresAt });
  });

  it('bearer takes precedence over a session cookie', async () => {
    const { mw, sessions, store } = setup();
    store.upsertUser({ id: '8', username: 'bob' });
    const cookie = 'paste_session=' + await sessionValue(sessions, { userId: '8', username: 'bob' });
    const id = await mw.identityFromRequest(new Request('http://x/', { headers: { Authorization: 'Bearer tok-alice', cookie } }));
    expect(id.userId).toBe('7');
  });

  it.each(['Bearer bogus', 'bearer bogus', 'BEARER\tbogus'])('invalid credential %s never falls through to cookie auth', async (authorization) => {
    const { mw, sessions } = setup();
    const cookie = 'paste_session=' + await sessionValue(sessions, { userId: '7', username: 'alice' });
    const id = await mw.identityFromRequest(new Request('http://x/', { headers: { Authorization: authorization, cookie } }));
    expect(id.source).toBe('');
  });

  it('deactivated user: token inert, session anonymous', async () => {
    const { mw, sessions, store } = setup();
    store.setUserActive('7', false);
    expect((await mw.identityFromRequest(new Request('http://x/', { headers: { Authorization: 'Bearer tok-alice' } }))).userId).toBe('');
    const cookie = 'paste_session=' + await sessionValue(sessions, { userId: '7', username: 'alice' });
    expect((await mw.identityFromRequest(new Request('http://x/', { headers: { cookie } }))).userId).toBe('');
  });

  it('session: is_admin read from DB, not the cookie; a session without a user row is anonymous (paste#23)', async () => {
    const { mw, sessions, store } = setup();
    store.setUserAdmin('7', true);
    let cookie = 'paste_session=' + await sessionValue(sessions, { userId: '7', username: 'stale-name', name: 'N' });
    let id = await mw.identityFromRequest(new Request('http://x/', { headers: { cookie } }));
    expect(id).toMatchObject({ userId: '7', username: 'stale-name', name: 'N', isAdmin: true, source: 'session' });
    cookie = 'paste_session=' + await sessionValue(sessions, { userId: 'ghost', username: 'ghost' });
    id = await mw.identityFromRequest(new Request('http://x/', { headers: { cookie } }));
    expect(id.userId).toBe('');
  });

  it('touches last_used on bearer lookup', async () => {
    const { mw, store } = setup();
    await mw.identityFromRequest(new Request('http://x/', { headers: { Authorization: 'Bearer tok-alice' } }));
    expect(store.lookupToken(hashToken('tok-alice')).lastUsed).not.toBeNull();
  });
});

describe('gates', () => {
  it('requireAuthAPI: 401 text/plain with challenge; passes when authenticated', async () => {
    const { mw } = setup();
    const res = mw.requireAuthAPI(await event(mw, 'http://x/api/pastes'))!;
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('unauthorized\n');
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('www-authenticate')).toBe(`Bearer realm="paste", resource_metadata="${RM}"`);
    expect(mw.requireAuthAPI(await event(mw, 'http://x/api/pastes', { headers: { Authorization: 'Bearer tok-alice' } }))).toBeNull();
  });

  it('requireAuth: browser GET redirects to /auth/login?redirect=<RequestURI>', async () => {
    const { mw } = setup();
    for (const accept of ['', '*/*', 'text/html,application/xhtml+xml']) {
      const headers: Record<string, string> = accept ? { Accept: accept } : {};
      const res = mw.requireAuth(await event(mw, 'http://x/mine?q=a b&x=1', { headers }))!;
      expect(res.status, accept).toBe(302);
      expect(res.headers.get('location')).toBe('/auth/login?redirect=%2Fmine%3Fq%3Da%2520b%26x%3D1');
      expect(await res.text()).toBe('<a href="/auth/login?redirect=%2Fmine%3Fq%3Da%2520b%26x%3D1">Found</a>.\n\n');
    }
  });

  it('requireAuth: non-browser or POST gets 401; open mode never redirects', async () => {
    const { mw } = setup();
    expect(mw.requireAuth(await event(mw, 'http://x/mine', { headers: { Accept: 'application/json' } }))!.status).toBe(401);
    expect(mw.requireAuth(await event(mw, 'http://x/account/tokens', { method: 'POST' }))!.status).toBe(401);
    const open = setup(false).mw;
    expect(open.requireAuth(await event(open, 'http://x/mine'))!.status).toBe(401);
  });

  it('requireAdmin: 401 anonymous, 403 non-admin, null for admin', async () => {
    const { mw, store } = setup();
    expect(mw.requireAdmin(await event(mw, 'http://x/api/admin/users'))!.status).toBe(401);
    const auth = { headers: { Authorization: 'Bearer tok-alice' } };
    const res = mw.requireAdmin(await event(mw, 'http://x/api/admin/users', auth))!;
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('forbidden: admin required\n');
    store.setUserAdmin('7', true);
    expect(mw.requireAdmin(await event(mw, 'http://x/api/admin/users', auth))).toBeNull();
  });

  it('requestURI keeps the escaped path and raw query', async () => {
    expect(requestURI(new URL('http://x/a%20b?c=d%26'))).toBe('/a%20b?c=d%26');
    expect(new MaxBytesError(5).message).toBe('http: request body too large');
  });
});


describe('expired bearer with a session', () => {
  it('never falls back to a valid cookie and leaves last_used unchanged', async () => {
    const { mw, sessions, store } = setup();
    createAPIToken(store, '7', 'expired', 'synthetic-expired-token', { expiresAt: new Date(Date.now() - 1000), scopes: ['read', 'write'] });
    const cookie = 'paste_session=' + await sessionValue(sessions, { userId: '7', username: 'alice' });
    const id = await mw.identityFromRequest(new Request('http://x/mcp', { headers: { Authorization: 'Bearer synthetic-expired-token', cookie } }));
    expect(id.userId).toBe('');
    expect(store.listTokens('7').find(t => t.name === 'expired')!.lastUsed).toBeNull();
  });
});
