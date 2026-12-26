import { generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newStore } from '#lib/server/storage/testutil.ts';
import { SessionStore } from './session';
import { cookieHeaderFrom, makeEvent } from './testutil';
import { ZitadelAgents } from './zitadel-agents';

const ORIGIN = 'https://paste.example.test';
const ISSUER = 'https://zitadel.example.test';
const PROJECT = '371000000000000009';
const AGENT = '371000000000000002';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

function token(change: Record<string, unknown> = {}): string {
  const at = Math.floor(Date.now() / 1000);
  const claims = {
    iss: ISSUER, aud: [PROJECT], sub: AGENT, iat: at, exp: at + 600,
    [`urn:zitadel:iam:org:project:${PROJECT}:roles`]: { user: { 1: 'example.test' } }, ...change,
  };
  const head = `${encode({ alg: 'RS256', kid: 'k1' })}.${encode(claims)}`;
  return `${head}.${sign('RSA-SHA256', Buffer.from(head), privateKey).toString('base64url')}`;
}

function setup(paste = 'local:bot') {
  const store = newStore();
  store.createLocalUser({ id: 'local:bot', username: 'bot', name: 'Bot' });
  store.ensureLocalAdmin('boss', 'Boss');
  const sessions = new SessionStore(store, 'k'.repeat(32), true);
  const agents = new ZitadelAgents({
    config: {
      zitadel: { issuer: ISSUER, clientId: 'c', clientSecret: 's', users: new Map(), projectId: PROJECT, agents: new Map([[AGENT, paste]]) },
    }, store, sessions,
    fetch: (async () => Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }] })) as typeof fetch,
  });
  const exchange = async (jwt = token()) => {
    const event = makeEvent(new Request(`${ORIGIN}/auth/zitadel/agent-session`, { method: 'POST', headers: { authorization: `Bearer ${jwt}` } }));
    const response = await agents.exchange(event);
    return { status: response.status, cookie: event.cookies.setCookieHeaders[0] };
  };
  return { store, sessions, exchange };
}

afterEach(() => void vi.useRealTimers());

describe('agent sign-in with Zitadel', () => {
  it('opens the listed Paste account for 15 minutes, however active it is', async () => {
    const { store, sessions, exchange } = setup();
    const before = store.listUsers();
    const { status, cookie } = await exchange();
    expect(status).toBe(204);
    expect(cookie).toContain('HttpOnly');
    const read = () => sessions.fromRequest(new Request(ORIGIN, { headers: { cookie: cookieHeaderFrom(cookie) } }));
    expect(await read()).toMatchObject({ userId: 'local:bot', username: 'bot' });
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: start + 14 * 60_000 });
    expect(await read()).not.toBeNull();
    vi.setSystemTime(start + 15 * 60_000 + 1000);
    expect(await read()).toBeNull();
    expect(store.listUsers()).toEqual(before);
  });

  it.each([
    ['another agent', { sub: '371000000000000003' }, 403],
    ['no project role', { [`urn:zitadel:iam:org:project:${PROJECT}:roles`]: {} }, 403],
    ['another project', { aud: ['1'] }, 401],
    ['another issuer', { iss: 'https://evil.example' }, 401],
    ['an expired token', { iat: 1, exp: 2 }, 401],
  ])('refuses %s', async (_name, change, want) => {
    expect(await setup().exchange(token(change))).toEqual({ status: want, cookie: undefined });
  });

  it('refuses a missing, deactivated or administrator account', async () => {
    expect((await setup('local:nobody').exchange()).status).toBe(403);
    expect((await setup('local:boss').exchange()).status).toBe(403);
    const { store, exchange } = setup();
    store.setUserActive('local:bot', false);
    expect(await exchange()).toEqual({ status: 403, cookie: undefined });
  });
});
