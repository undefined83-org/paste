import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig, parseZitadelUsers, validateZitadel, type Config } from '#lib/server/config.ts';
import { newStore } from '#lib/server/storage/testutil.ts';
import { SessionStore } from './session';
import { cookieHeaderFrom, makeEvent, withCookies } from './testutil';
import { Zitadel, ZITADEL_FLOW_COOKIE } from './zitadel';

const ORIGIN = 'https://paste.example.test';
const ISSUER = 'https://zitadel.example.test';
const OPERATOR = '371000000000000001';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

function idToken(claims: Record<string, unknown>): string {
  const head = `${encode({ alg: 'RS256', kid: 'k1' })}.${encode(claims)}`;
  return `${head}.${sign('RSA-SHA256', Buffer.from(head), privateKey).toString('base64url')}`;
}

function setup(users = `${OPERATOR}=34`) {
  const store = newStore();
  const account = store.signInGitLab('gitlab.example.test', '34', { username: 'alice.k', email: 'a@k', name: 'Alice' });
  const sessions = new SessionStore(store, 'k'.repeat(32), true);
  const claims: Record<string, unknown> = {};
  let verifier = '';
  const fakeFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (String(input) === `${ISSUER}/oauth/v2/keys`) {
      return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] });
    }
    verifier = new URLSearchParams(String(init.body)).get('code_verifier') ?? '';
    return Response.json({ access_token: 'at', token_type: 'Bearer', id_token: idToken(claims) });
  }) as typeof fetch;
  const zitadel = new Zitadel({
    config: {
      publicUrl: ORIGIN, gitlabUrl: 'https://gitlab.example.test',
      zitadel: { issuer: ISSUER, clientId: 'client', clientSecret: 'secret', users: parseZitadelUsers(users), projectId: '', agents: new Map() },
    }, store, sessions, fetch: fakeFetch,
  });
  const signIn = async (change: Record<string, unknown> = {}, redirect = '/mine') => {
    const startEvent = makeEvent(new Request(`${ORIGIN}/auth/zitadel/start?redirect=${encodeURIComponent(redirect)}`));
    const started = withCookies(zitadel.login(startEvent), startEvent.cookies);
    const location = new URL(started.headers.get('location')!);
    const at = Math.floor(Date.now() / 1000);
    Object.assign(claims, {
      iss: ISSUER, aud: 'client', sub: OPERATOR, iat: at, exp: at + 300,
      nonce: location.searchParams.get('nonce'), preferred_username: 'someone-else', ...change,
    });
    const event = makeEvent(new Request(`${ORIGIN}/auth/zitadel/callback?code=c&state=${location.searchParams.get('state')}`, {
      headers: { cookie: cookieHeaderFrom(started.headers.get('set-cookie')!) },
    }));
    const response = await zitadel.callback(event);
    const session = event.cookies.setCookieHeaders.find((c) => c.startsWith('paste_session='));
    return { location, response, session, cookies: event.cookies.setCookieHeaders, verifier };
  };
  return { store, sessions, account, zitadel, signIn };
}

describe('Zitadel sign-in', () => {
  it('opens the existing GitLab account and leaves every account as it was', async () => {
    const { store, sessions, account, signIn } = setup();
    const before = store.listUsers();
    const { location, response, session, cookies, verifier } = await signIn();
    expect(location.origin + location.pathname).toBe(`${ISSUER}/oauth/v2/authorize`);
    expect(location.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/auth/zitadel/callback`);
    expect(location.searchParams.get('code_challenge')).toBe(createHash('sha256').update(verifier).digest('base64url'));
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/mine');
    const request = new Request(ORIGIN, { headers: { cookie: cookieHeaderFrom(session!) } });
    expect(await sessions.fromRequest(request)).toMatchObject({ userId: account.userId, username: 'alice.k' });
    expect(cookies.some((c) => c.startsWith(`${ZITADEL_FLOW_COOKIE}=;`) && c.includes('Max-Age=0'))).toBe(true);
    expect(store.listUsers()).toEqual(before);
  });

  it('refuses a Zitadel user who is not listed, even with the same username', async () => {
    const { store, signIn } = setup();
    const { response, session } = await signIn({ sub: '371000000000000002', preferred_username: 'alice.k' });
    expect(response.status).toBe(403);
    expect(session).toBeUndefined();
    expect(store.listUsers()).toHaveLength(1);
  });

  it('refuses a listed user whose GitLab account is unknown here or deactivated', async () => {
    const unknown = await setup(`${OPERATOR}=35`).signIn();
    expect([unknown.response.status, unknown.session]).toEqual([403, undefined]);
    const { store, account, signIn } = setup();
    store.setUserActive(account.userId, false);
    const deactivated = await signIn();
    expect([deactivated.response.status, deactivated.session]).toEqual([403, undefined]);
  });

  it.each([
    ['another issuer', { iss: 'https://evil.example' }], ['another client', { aud: 'other' }],
    ['a replayed nonce', { nonce: 'old' }], ['an expired token', { exp: 1 }],
  ])('refuses an ID token from %s', async (_name, change) => {
    const { response, session } = await setup().signIn(change);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(session).toBeUndefined();
  });

  it('never returns to another site, and starts again without the browser cookie', async () => {
    const { zitadel, signIn } = setup();
    expect((await signIn({}, 'https://evil.example')).response.headers.get('location')).toBe('/');
    const event = makeEvent(new Request(`${ORIGIN}/auth/zitadel/callback?code=c&state=s`));
    const response = await zitadel.callback(event);
    expect(response.headers.get('location')).toBe('/auth/login');
  });
});

describe('Zitadel settings', () => {
  const env = {
    ZITADEL_ISSUER: ISSUER, ZITADEL_CLIENT_ID: 'c', ZITADEL_CLIENT_SECRET: 's', ZITADEL_USERS: ' 1=34, 2=35 ',
    GITLAB_CLIENT_ID: 'g', GITLAB_CLIENT_SECRET: 'g',
  };
  const check = (change: Record<string, string>) => () => {
    const config: Config = loadConfig({ ...env, ...change }, { validate: false });
    validateZitadel(config);
    return config.zitadel;
  };

  it('is off without settings and on with all four', () => {
    expect(check({ ZITADEL_ISSUER: '', ZITADEL_CLIENT_ID: '', ZITADEL_CLIENT_SECRET: '', ZITADEL_USERS: '' })().issuer).toBe('');
    expect([...check({})().users]).toEqual([['1', '34'], ['2', '35']]);
  });

  it('lists agents only together with the project, and only as accounts Paste keeps', () => {
    const agents = { ZITADEL_PROJECT_ID: '9', ZITADEL_AGENTS: '7=local:auth' };
    expect([...check(agents)().agents]).toEqual([['7', 'local:auth']]);
    expect(check({ ...agents, ZITADEL_PROJECT_ID: '' })).toThrow('Set both');
    expect(check({ ...agents, ZITADEL_AGENTS: '' })).toThrow('Set both');
    for (const value of ['7=34', '7=gitlab.example.test:34', '7=local:a,7=local:b']) {
      expect(check({ ...agents, ZITADEL_AGENTS: value })).toThrow('ZITADEL_AGENTS must list');
    }
  });

  it('turns GitLab sign-in off only while Zitadel can sign people in', () => {
    expect(loadConfig({ ...env, GITLAB_SIGN_IN: 'false' }, { validate: false }).gitlabSignIn).toBe(false);
    expect(check({ GITLAB_SIGN_IN: 'false' })).not.toThrow();
    const none = { ZITADEL_ISSUER: '', ZITADEL_CLIENT_ID: '', ZITADEL_CLIENT_SECRET: '', ZITADEL_USERS: '' };
    expect(check({ ...none, GITLAB_SIGN_IN: 'false' })).toThrow('needs the Zitadel settings');
  });

  it('names what is missing or wrong, never a value', () => {
    expect(check({ ZITADEL_USERS: '' })).toThrow('set ZITADEL_USERS, or none');
    expect(check({ ZITADEL_ISSUER: ISSUER + '/' })).toThrow('ZITADEL_ISSUER must be');
    expect(check({ ZITADEL_ISSUER: 'http://zitadel.example.test' })).toThrow('ZITADEL_ISSUER must be');
    expect(check({ GITLAB_CLIENT_ID: '' })).toThrow('needs GITLAB_CLIENT_ID');
    for (const users of ['1', '1=a', '1=2=3', '1=34,1=35', '*=34']) expect(check({ ZITADEL_USERS: users })).toThrow('ZITADEL_USERS must list');
  });
});
