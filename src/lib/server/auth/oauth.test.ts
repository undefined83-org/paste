import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { newStore } from '#lib/server/storage/testutil.ts';
import { OAuth, FLOW_COOKIE } from './oauth';
import { SessionStore } from './session';
import { cookieHeaderFrom, makeEvent, withCookies } from './testutil';

const SECRET = 'k'.repeat(32);
const ORIGIN = 'https://paste.example.test';
const ADMIN = {
  id: 34, username: 'alice.k', email: 'a@k', name: 'Alice', avatar_url: 'https://a/png',
  created_by: { id: 1, username: 'root' }, namespace: { id: 77 },
};

function setup(opts: { allowed?: string[]; user?: unknown; tokenStatus?: number; tokenBody?: string } = {}) {
  const store = newStore();
  const sessions = new SessionStore(store, SECRET, true);
  const calls: { url: string; init: RequestInit }[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith('/oauth/token')) return new Response(opts.tokenBody ?? JSON.stringify({ access_token: 'at-123', token_type: 'Bearer' }), {
      status: opts.tokenStatus ?? 200, headers: { 'Content-Type': 'application/json' },
    });
    if (url.endsWith('/api/v4/user')) return new Response(JSON.stringify(opts.user ?? ADMIN));
    return new Response('nope', { status: 404 });
  }) as typeof fetch;
  const oauth = new OAuth({
    gitlabUrl: 'https://gitlab.example.test/', clientId: 'client-id', clientSecret: 'client-secret',
    redirectUrl: ORIGIN + '/auth/callback', allowedUsers: opts.allowed, store, sessions, fetch: fakeFetch,
  });
  return { store, sessions, oauth, calls };
}

function startFlow(oauth: OAuth, returnTo?: string) {
  const event = makeEvent(new Request(ORIGIN + '/auth/start' + (returnTo === undefined ? '' : '?redirect=' + encodeURIComponent(returnTo))));
  const response = withCookies(oauth.login(event), event.cookies);
  const location = new URL(response.headers.get('location')!);
  const state = location.searchParams.get('state')!;
  const cookie = cookieHeaderFrom(response.headers.get('set-cookie')!);
  const callback = (query = `state=${state}&code=the-code`, cookieOverride = cookie) => {
    const event = makeEvent(new Request(ORIGIN + '/auth/callback?' + query, { headers: { cookie: cookieOverride } }));
    return { event, response: oauth.callback(event) };
  };
  return { response, location, state, cookie, callback };
}

function sessionRequest(event: ReturnType<typeof makeEvent>): Request {
  const cookie = event.cookies.setCookieHeaders.find((s) => s.startsWith('paste_session='))!;
  return new Request(ORIGIN, { headers: { cookie: cookieHeaderFrom(cookie) } });
}

describe('SDK GitLab login flow', () => {
  it('start uses PKCE S256 and a sealed browser cookie, with no SQLite state', () => {
    const { oauth } = setup();
    const { response, location, cookie } = startFlow(oauth, '/mine');
    expect(response.status).toBe(302);
    expect(location.origin + location.pathname).toBe('https://gitlab.example.test/oauth/authorize');
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(location.searchParams.get('scope')).toBe('read_user');
    expect(location.searchParams.get('redirect_uri')).toBe(ORIGIN + '/auth/callback');
    expect(cookie).toMatch(new RegExp('^' + FLOW_COOKIE + '='));
    expect(response.headers.get('set-cookie')).toMatch(/HttpOnly; Secure; SameSite=Lax/);
  });

  it.each(['', 'https://evil.example', '//evil.example', '/\\evil', '/a\\b', '/%0d%0aLocation:x', '/auth/start'])('unsafe returnTo %j goes home', async (returnTo) => {
    const { oauth } = setup();
    const { response } = startFlow(oauth, returnTo).callback();
    expect((await response).headers.get('location')).toBe('/');
  });

  it('callback exchanges the sealed verifier, signs in, and sets the same 30-day cookie', async () => {
    const { oauth, store, sessions, calls } = setup();
    const flow = startFlow(oauth, '/account?tab=tokens');
    const { event, response } = flow.callback();
    expect((await response).headers.get('location')).toBe('/account?tab=tokens');
    const tokenCall = calls.find((c) => c.url.endsWith('/oauth/token'))!;
    const form = new URLSearchParams(String(tokenCall.init.body));
    expect(form.get('code')).toBe('the-code');
    expect(form.get('client_id')).toBe('client-id');
    expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url')).toBe(flow.location.searchParams.get('code_challenge'));
    expect(new Headers(calls[1].init.headers).get('authorization')).toBe('Bearer at-123');
    expect(calls).toHaveLength(2);
    expect(store.getUser('gitlab.example.test:34').username).toBe('alice.k');
    expect(await sessions.fromRequest(sessionRequest(event))).toMatchObject({
      userId: 'gitlab.example.test:34', username: 'alice.k', avatarUrl: 'https://a/png',
    });
    expect(event.cookies.setCookieHeaders).toHaveLength(2);
    expect(event.cookies.setCookieHeaders[0]).toMatch(/^paste_login_flow=; .*Max-Age=0/);
    const maxAge = Number(/Max-Age=(\d+)/.exec(event.cookies.setCookieHeaders[1])![1]);
    expect(maxAge).toBeGreaterThanOrEqual(2591999);
    expect(maxAge).toBeLessThanOrEqual(2592000);
  });

  it('rejects callback without the initiating browser cookie (login CSRF)', async () => {
    const { oauth, calls } = setup();
    const { event, response } = startFlow(oauth).callback(undefined, '');
    const res = await response;
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/auth/login');
    expect(calls).toHaveLength(0);
    expect(event.cookies.setCookieHeaders).toHaveLength(1);
    expect(event.cookies.setCookieHeaders[0]).toMatch(/^paste_login_flow=; .*Max-Age=0/);
  });

  it('rejects a mismatched state and another browser flow cookie', async () => {
    const { oauth, calls } = setup();
    const first = startFlow(oauth);
    const second = startFlow(oauth);
    expect((await first.callback('state=wrong&code=c').response).headers.get('location')).toBe('/auth/login');
    expect((await first.callback(undefined, second.cookie).response).headers.get('location')).toBe('/auth/login');
    expect(calls).toHaveLength(0);
  });

  it('a retry after cookie clearing bounces home if signed in, otherwise to login', async () => {
    const { oauth } = setup();
    const flow = startFlow(oauth);
    const completed = flow.callback();
    await completed.response;
    const cookie = sessionRequest(completed.event).headers.get('cookie')!;
    expect((await flow.callback(undefined, cookie).response).headers.get('location')).toBe('/');
    expect((await flow.callback(undefined, '').response).headers.get('location')).toBe('/auth/login');
  });

  it('existing GitLab subject resolves to the same Paste user, never a nested id (#23)', async () => {
    const { oauth, store, sessions } = setup();
    store.upsertUser({ id: 'existing-user', username: 'old-name', source: 'gitlab' });
    store.adoptUser('existing-user', 'gitlab.example.test', '34');
    const { event, response } = startFlow(oauth).callback();
    expect((await response).status).toBe(302);
    expect((await sessions.fromRequest(sessionRequest(event)))?.userId).toBe('existing-user');
    expect(store.getUser('existing-user')).toMatchObject({ id: 'existing-user', username: 'alice.k' });
    expect(() => store.getUser('gitlab.example.test:1')).toThrow();
    expect(() => store.getUser('gitlab.example.test:34')).toThrow();
  });

  it('never signs into an unadopted old-instance numeric row (#17, #18)', async () => {
    const { oauth, store } = setup();
    store.upsertUser({ id: '34', username: 'someone-else', source: 'gitlab' });
    store.setUserAdmin('34', true);
    expect((await startFlow(oauth).callback().response).status).toBe(302);
    expect(store.getUser('34')).toMatchObject({ username: 'someone-else', isAdmin: true });
    expect(store.getUser('gitlab.example.test:34').isAdmin).toBe(false);
  });

  it('local-account names are reserved (#19)', async () => {
    const { oauth, store } = setup({ user: { id: 77, username: 'local-admin' } });
    const admin = store.ensureLocalAdmin('local-admin', 'Local Admin');
    const before = store.getUser(admin.id);
    const { event, response } = startFlow(oauth).callback();
    expect((await response).status).toBe(409);
    expect(event.cookies.setCookieHeaders).toHaveLength(1); // clears flow only
    expect(store.getUser(admin.id)).toEqual(before);
  });

  it('deactivated identities stay refused (#23)', async () => {
    const { oauth, store } = setup();
    store.signInGitLab('gitlab.example.test', '34', { username: 'alice.k' });
    store.setUserActive('gitlab.example.test:34', false);
    const { event, response } = startFlow(oauth).callback();
    expect((await response).status).toBe(403);
    expect(event.cookies.setCookieHeaders).toHaveLength(1);
  });

  it('storage failures show a plain error without SQL details', async () => {
    const { oauth, store } = setup();
    store.signInGitLab = () => { throw new Error('UNIQUE constraint failed: users.username'); };
    const res = await startFlow(oauth).callback().response;
    expect(res.status).toBe(500);
    expect(await res.text()).not.toMatch(/UNIQUE|constraint/);
  });

  it('allowlist remains case insensitive', async () => {
    const allowed = setup({ allowed: ['ALICE.K'] });
    expect((await startFlow(allowed.oauth).callback().response).status).toBe(302);
    const denied = setup({ allowed: ['other'] });
    expect((await startFlow(denied.oauth).callback().response).status).toBe(403);
  });

  it('provider refusal clears the flow cookie and shows only the SDK error', async () => {
    const { oauth } = setup();
    const flow = startFlow(oauth);
    const { event, response } = flow.callback(`error=access_denied&error_description=secret-detail&state=${flow.state}`);
    const res = await response;
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('provider_denied\n');
    expect(event.cookies.setCookieHeaders).toHaveLength(1);
  });

  it('a refusal without the right state goes back to the sign-in page', async () => {
    const { oauth, calls } = setup();
    const { event, response } = startFlow(oauth).callback('error=access_denied');
    const res = await response;
    expect([res.status, res.headers.get('location')]).toEqual([302, '/auth/login']);
    expect(event.cookies.setCookieHeaders).toHaveLength(1);
    expect(calls).toHaveLength(0);
  });

  it('failed token exchange is sanitised and does not fetch a user', async () => {
    const { oauth, calls } = setup({ tokenStatus: 400, tokenBody: '{"error":"invalid_grant","error_description":"private"}' });
    const res = await startFlow(oauth).callback().response;
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('login_failed\n');
    expect(calls).toHaveLength(1);
  });

  it.each([{ id: '34' }, { id: 1.5 }, { id: 0 }, { id: 9007199254740992 }, { created_by: { id: 1 } }])('only accepts a safe top-level numeric id: %j', async (user) => {
    const { oauth, store } = setup({ user: { username: 'bad', ...user } });
    expect((await startFlow(oauth).callback().response).status).toBe(502);
    expect(store.listUsers().some((u) => u.username === 'bad')).toBe(false);
  });

  it('logout revokes the server session and keeps its redirect', async () => {
    const { oauth, sessions } = setup();
    const completed = startFlow(oauth).callback();
    await completed.response;
    const request = sessionRequest(completed.event);
    const ev = makeEvent(new Request(ORIGIN + '/auth/logout', { method: 'POST', headers: request.headers }));
    const res = await oauth.logout(ev);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/auth/signed-out');
    expect(ev.cookies.setCookieHeaders[0]).toMatch(/^paste_session=; .*Max-Age=0/);
    expect(await sessions.fromRequest(request)).toBeNull();
  });
});
