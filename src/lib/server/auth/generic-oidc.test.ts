import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig, oauthConfigured, validateOidc } from '#lib/server/config.ts';
import { newStore } from '#lib/server/storage/testutil.ts';
import { GenericOidc, OIDC_FLOW_COOKIE } from './generic-oidc';
import { SessionStore } from './session';
import { cookieHeaderFrom, makeEvent, withCookies } from './testutil';

const ORIGIN = 'https://paste.example.test';
const ISSUER = 'https://auth.example.test';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

function idToken(claims: Record<string, unknown>): string {
  const head = `${encode({ alg: 'RS256', kid: 'k1' })}.${encode(claims)}`;
  return `${head}.${sign('RSA-SHA256', Buffer.from(head), privateKey).toString('base64url')}`;
}

function setup(allowedUsers: string[] = []) {
  const store = newStore();
  const sessions = new SessionStore(store, 'k'.repeat(32), true);
  const claims: Record<string, unknown> = {};
  let verifier = '';
  const fakeFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (String(input) === `${ISSUER}/jwks`) {
      return Response.json({
        keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }],
      });
    }
    verifier = new URLSearchParams(String(init.body)).get('code_verifier') ?? '';
    return Response.json({ access_token: 'at', token_type: 'Bearer', id_token: idToken(claims) });
  }) as typeof fetch;

  const provider = new GenericOidc({
    config: {
      publicUrl: ORIGIN,
      oidc: {
        issuer: ISSUER,
        clientId: 'paste-client',
        clientSecret: 'paste-secret',
        authorizationEndpoint: `${ISSUER}/authorize`,
        tokenEndpoint: `${ISSUER}/token`,
        jwksUri: `${ISSUER}/jwks`,
        scopes: ['openid', 'profile', 'email'],
        allowedUsers,
      },
    },
    store,
    sessions,
    fetch: fakeFetch,
  });

  const signIn = async (change: Record<string, unknown> = {}, redirect = '/mine') => {
    const startEvent = makeEvent(new Request(`${ORIGIN}/auth/oidc/start?redirect=${encodeURIComponent(redirect)}`));
    const started = withCookies(provider.login(startEvent), startEvent.cookies);
    const location = new URL(started.headers.get('location')!);
    const at = Math.floor(Date.now() / 1000);
    Object.assign(claims, {
      iss: ISSUER,
      aud: 'paste-client',
      sub: 'user-42',
      preferred_username: 'alice',
      email: 'alice@example.test',
      name: 'Alice',
      iat: at,
      exp: at + 300,
      nonce: location.searchParams.get('nonce'),
      ...change,
    });
    const cbUrl = `${ORIGIN}/auth/oidc/callback?code=c&state=${location.searchParams.get('state')}`;
    const event = makeEvent(
      new Request(cbUrl, { headers: { cookie: cookieHeaderFrom(started.headers.get('set-cookie')!) } }),
    );
    const response = await provider.callback(event);
    const session = event.cookies.setCookieHeaders.find((c) => c.startsWith('paste_session='));
    return { location, response, session, cookies: event.cookies.setCookieHeaders, verifier };
  };

  return { store, sessions, provider, signIn };
}

describe('Generic OIDC sign-in (paste#83)', () => {
  it('completes PKCE flow and provisions user keyed by (issuer host, sub)', async () => {
    const { store, sessions, signIn } = setup();
    const { location, response, session, cookies, verifier } = await signIn();
    expect(location.origin + location.pathname).toBe(`${ISSUER}/authorize`);
    expect(location.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/auth/oidc/callback`);
    expect(location.searchParams.get('code_challenge')).toBe(
      createHash('sha256').update(verifier).digest('base64url'),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/mine');
    const req = new Request(ORIGIN, { headers: { cookie: cookieHeaderFrom(session!) } });
    expect(await sessions.fromRequest(req)).toMatchObject({ username: 'alice', email: 'alice@example.test' });
    expect(cookies.some((c) => c.startsWith(`${OIDC_FLOW_COOKIE}=;`) && c.includes('Max-Age=0'))).toBe(true);
    expect(store.listUsers()).toHaveLength(1);
    expect(store.listUsers()[0].id).toBe('auth.example.test:user-42');
  });

  it('enforces OIDC_ALLOWED_USERS allowlist across sub, username, and email', async () => {
    const { store, signIn } = setup(['bob@example.test']);
    const refused = await signIn();
    expect(refused.response.status).toBe(403);
    expect(refused.session).toBeUndefined();
    expect(store.listUsers()).toHaveLength(0);

    const allowed = await signIn({ sub: 'user-99', preferred_username: 'bob', email: 'bob@example.test' });
    expect(allowed.response.status).toBe(302);
    expect(allowed.session).toBeDefined();
  });

  it('refuses deactivated users and blocks open redirects', async () => {
    const { store, signIn } = setup();
    const first = await signIn({}, 'https://evil.example');
    expect(first.response.headers.get('location')).toBe('/');
    store.setUserActive(store.listUsers()[0].id, false);
    const blocked = await signIn();
    expect(blocked.response.status).toBe(403);
    expect(blocked.session).toBeUndefined();
  });

  it('validates OIDC_* config completeness and https requirement', () => {
    const full = {
      SESSION_SECRET: 's'.repeat(32),
      OIDC_ISSUER: ISSUER,
      OIDC_CLIENT_ID: 'c',
      OIDC_CLIENT_SECRET: 's',
      OIDC_AUTHORIZATION_URL: `${ISSUER}/authorize`,
      OIDC_TOKEN_URL: `${ISSUER}/token`,
      OIDC_JWKS_URL: `${ISSUER}/jwks`,
    };
    const cfg = loadConfig(full);
    expect(oauthConfigured(cfg)).toBe(true);
    expect(() => validateOidc(cfg)).not.toThrow();

    expect(() => loadConfig({ ...full, OIDC_JWKS_URL: '' })).toThrow('OIDC settings are incomplete');
    expect(() => loadConfig({ ...full, OIDC_ISSUER: 'http://insecure.test' })).toThrow('must be an https URL');
  });
});
