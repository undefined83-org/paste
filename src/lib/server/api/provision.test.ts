// POST /api/provision/agents through the real hooks pipeline: identity, the 'provision'
// gate and the handler. The provisioning token is minted the way the CLI mints it.
import type { Database } from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { callPipeline, json, newTestApp } from '../../../../test/helpers';
import { createAPIToken, hashToken } from '#lib/server/auth/token.ts';
import { parseTokenPolicy, parseTokenScopes, TokenPolicyError } from '#lib/server/auth/token-policy.ts';
import type { ProvisionAgentResp } from './provision';

const PROVISION = 'provision-secret-1234567890';
const OTHER_PROVISION = 'other-provision-secret-123456';
const ADMIN = 'admin-secret-1234567890';
const PLAIN = 'plain-secret-1234567890';

function rig() {
  const a = newTestApp();
  const st = a.store;
  const admin = st.ensureLocalAdmin('local-admin', 'Local Admin');
  createAPIToken(st, admin.id, 'admin', ADMIN, { expiresAt: null, scopes: ['read', 'write'] });
  st.createLocalUser({ id: 'local:client-provisioner', username: 'client-provisioner', isAdmin: false });
  createAPIToken(st, 'local:client-provisioner', 'provision', PROVISION, { expiresAt: null, scopes: ['provision'] });
  createAPIToken(st, 'local:client-provisioner', 'plain', PLAIN, { expiresAt: null, scopes: ['read', 'write'] });
  st.createLocalUser({ id: 'local:other-provisioner', username: 'other-provisioner', isAdmin: false });
  createAPIToken(st, 'local:other-provisioner', 'provision', OTHER_PROVISION, { expiresAt: null, scopes: ['provision'] });
  const call = (method: string, path: string, token: string, body?: unknown) => {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers['Authorization'] = 'Bearer ' + token;
    return callPipeline(method, path, { body: body === undefined ? null : JSON.stringify(body), headers });
  };
  const provision = (body: unknown, token = PROVISION) => call('POST', '/api/provision/agents', token, body);
  return { store: st, call, provision };
}

describe('POST /api/provision/agents', () => {
  it('creates a non-admin local account and returns its read/write token once', async () => {
    const r = rig();
    const res = await r.provision({ username: 'na-report-bot', name: 'Report Bot' });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await json(res)) as ProvisionAgentResp;
    expect(body).toMatchObject({
      user_id: 'local:na-report-bot', username: 'na-report-bot', created: true, name: 'provisioned',
      expires_at: null, scopes: ['read', 'write'], hash: hashToken(body.token),
    });
    expect(Object.keys(body)).toEqual(['user_id', 'username', 'created', 'token', 'hash', 'name', 'created_at', 'expires_at', 'scopes']);
    expect(r.store.getUser('local:na-report-bot')).toMatchObject({ name: 'Report Bot', isAdmin: false, source: 'local', provisionedBy: 'local:client-provisioner' });

    // The new token works as the agent, on pastes only.
    const made = await r.call('POST', '/api/pastes', body.token, { content: 'hello' });
    expect(made.status).toBe(201);
    expect((await r.call('GET', '/api/admin/users', body.token)).status).toBe(403);
    expect((await r.provision({ username: 'na-second' }, body.token)).status).toBe(403);
  });

  it('replaces the token when called again, so one working token remains', async () => {
    const r = rig();
    const first = (await json(await r.provision({ username: 'na-bot', name: 'Bot' }))) as ProvisionAgentResp;
    // A token an admin added for the same account is not the route's to remove.
    createAPIToken(r.store, 'local:na-bot', 'by-hand', 'by-hand-secret-1234567890');
    const res = await r.provision({ username: 'na-bot', name: 'Renamed' });
    expect(res.status).toBe(200);
    const second = (await json(res)) as ProvisionAgentResp;
    expect(second.created).toBe(false);
    expect(second.token).not.toBe(first.token);
    expect((await r.call('GET', '/api/pastes', first.token)).status).toBe(401);
    expect((await r.call('GET', '/api/pastes', second.token)).status).toBe(200);
    expect(r.store.listTokens('local:na-bot').map((t) => t.name).sort()).toEqual(['by-hand', 'provisioned']);
    expect(r.store.getUser('local:na-bot').name).toBe('Bot');
  });

  it('honours expires_at and refuses a malformed one', async () => {
    const r = rig();
    const at = new Date(Date.now() + 86400000).toISOString();
    const body = (await json(await r.provision({ username: 'na-short', expires_at: at }))) as ProvisionAgentResp;
    expect(new Date(body.expires_at!).getTime()).toBe(Math.floor(new Date(at).getTime() / 1000) * 1000);
    expect((await r.provision({ username: 'na-bad', expires_at: 'tomorrow' })).status).toBe(400);
    expect(() => r.store.getUser('local:na-bad')).toThrow();
  });

  it('cannot give out a token that outlives the provisioning token', async () => {
    const r = rig();
    createAPIToken(r.store, 'local:client-provisioner', 'short', 'short-provision-secret-12345', { expiresAt: new Date(Date.now() + 3600000), scopes: ['provision'] });
    const res = await r.provision({ username: 'na-forever' }, 'short-provision-secret-12345');
    expect(res.status).toBe(400);
    expect(() => r.store.getUser('local:na-forever')).toThrow();
  });

  it.each([
    ['no credential', '', 401],
    ['an admin token', ADMIN, 403],
    ['a read/write token of the provisioner account', PLAIN, 403],
  ])('refuses %s', async (_n, token, status) => {
    const r = rig();
    const res = await r.provision({ username: 'na-x' }, token);
    expect(res.status).toBe(status);
    expect(() => r.store.getUser('local:na-x')).toThrow();
  });

  it.each([
    ['an admin', 'local-admin'],
    ['its own account', 'client-provisioner'],
    ['an account made by hand', 'by-hand'],
    ['an account another provisioner made', 'na-theirs'],
    ['a GitLab account', 'person'],
    ['an account made admin behind the store', 'na-promoted'],
  ])('never mints for %s', async (_n, username) => {
    const r = rig();
    r.store.createLocalUser({ id: 'local:by-hand', username: 'by-hand', isAdmin: false });
    r.store.upsertUser({ id: '42', username: 'person', source: 'gitlab' });
    expect((await r.provision({ username: 'na-theirs' }, OTHER_PROVISION)).status).toBe(201);
    expect((await r.provision({ username: 'na-promoted' })).status).toBe(201);
    // The store refuses to promote a provisioned account; a row edited by hand still gets no token.
    expect(() => r.store.setUserAdmin('local:na-promoted', true)).toThrow('cannot be an admin');
    expect(r.store.getUser('local:na-promoted').isAdmin).toBe(false);
    (r.store as unknown as { db: Database }).db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run('local:na-promoted');
    const before = r.store.listUsers().flatMap((u) => r.store.listTokens(u.id).map((t) => t.hash)).sort();
    const res = await r.provision({ username });
    expect(res.status).toBe(409);
    expect(await json(res)).toEqual({ error: 'username is taken by an account this provisioner did not create' });
    expect(r.store.listUsers().flatMap((u) => r.store.listTokens(u.id).map((t) => t.hash)).sort()).toEqual(before);
  });

  it('refuses a deactivated account it created', async () => {
    const r = rig();
    const first = (await json(await r.provision({ username: 'na-gone' }))) as ProvisionAgentResp;
    r.store.setUserActive('local:na-gone', false);
    const res = await r.provision({ username: 'na-gone' });
    expect(res.status).toBe(409);
    expect(await json(res)).toEqual({ error: 'account is deactivated' });
    expect(r.store.listTokens('local:na-gone').map((t) => t.hash)).toEqual([first.hash]);
  });

  it.each([[{ username: 'UPPER' }], [{ username: '' }], [{ username: 'a'.repeat(33) }], [{}]])('refuses %j', async (body) => {
    const r = rig();
    expect((await r.provision(body)).status).toBe(400);
    expect(r.store.listUsers().map((u) => u.username).sort()).toEqual(['local-admin', 'client-provisioner', 'other-provisioner']);
  });

  it('ignores is_admin in the body', async () => {
    const r = rig();
    expect((await r.provision({ username: 'na-sneaky', is_admin: true })).status).toBe(201);
    expect(r.store.getUser('local:na-sneaky').isAdmin).toBe(false);
  });

  it('answers other methods with 405', async () => {
    const r = rig();
    expect((await r.call('GET', '/api/provision/agents', PROVISION)).status).toBe(405);
  });
});

describe('the provision scope', () => {
  it('opens nothing but the provisioning route', async () => {
    const r = rig();
    const mine = await r.call('POST', '/api/pastes', PLAIN, { content: 'private', visibility: 'private' });
    const { id } = (await json(mine)) as { id: string };
    for (const [method, path, body] of [
      ['GET', '/api/pastes'], ['POST', '/api/pastes', { content: 'x' }], ['GET', `/api/pastes/${id}`], ['DELETE', `/api/pastes/${id}`],
      ['GET', '/api/me'], ['GET', '/api/tokens'], ['POST', '/api/tokens', { name: 'x' }], ['GET', '/api/admin/users'],
      ['POST', '/api/admin/users', { username: 'x' }], ['POST', '/api/admin/users/local:local-admin/tokens', {}],
    ] as [string, string, unknown?][]) {
      const res = await r.call(method, path, PROVISION, body);
      expect([403, 404], `${method} ${path} -> ${res.status}`).toContain(res.status);
    }
    r.store.setUserAdmin('local:client-provisioner', true);
    expect((await r.call('GET', '/api/admin/users', PROVISION)).status).toBe(403);
    expect((await r.call('POST', '/api/admin/users/local:local-admin/tokens', PROVISION, {})).status).toBe(403);
    // Promoted to admin, the account also loses the provisioning route.
    const res = await r.provision({ username: 'na-late' });
    expect([res.status, await res.text()]).toEqual([403, 'forbidden: an admin account cannot hold a provisioning token\n']);
    expect(() => r.store.getUser('local:na-late')).toThrow();
  });

  // SvelteKit serves paths the route table does not list; none of them may run for this token.
  it.each([
    ['GET', '/account'], ['GET', '/account/'], ['GET', '/account/__data.json?x-sveltekit-trailing-slash=1'], ['GET', '/account/__data.json'],
    ['GET', '/'], ['GET', '/__data.json'], ['GET', '/no-such-page'], ['GET', '/api/no-such-route'], ['GET', '/api/provision/agents/'],
    ['POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }], ['GET', '/healthz'],
  ] as [string, string, unknown?][])('refuses %s %s before any page or tool runs', async (method, path, body) => {
    const r = rig();
    const res = await r.call(method, path, PROVISION, body);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('forbidden: this token only provisions accounts');
    // The same request with a read/write token is not refused by this rule.
    expect(await (await r.call(method, path, PLAIN, body)).text()).not.toContain('only provisions accounts');
  });

  it('shares its accounts between the tokens of one provisioner account, not with another account', async () => {
    const r = rig();
    createAPIToken(r.store, 'local:client-provisioner', 'provision-2', 'second-provision-secret-12345', { expiresAt: null, scopes: ['provision'] });
    expect((await r.provision({ username: 'na-shared' })).status).toBe(201);
    expect((await r.provision({ username: 'na-shared' }, 'second-provision-secret-12345')).status).toBe(200);
    expect((await r.provision({ username: 'na-shared' }, OTHER_PROVISION)).status).toBe(409);
    expect(r.store.listTokens('local:na-shared')).toHaveLength(1);
  });

  // The gate admits the request before its body is read. What happens to the credential in
  // between is played here by changing it just before the store is asked to write.
  it.each([
    ['its token is revoked', (st: ReturnType<typeof rig>['store']) => st.deleteToken(hashToken(PROVISION), 'local:client-provisioner')],
    ['its token expires', (st: ReturnType<typeof rig>['store']) => {
      (st as unknown as { db: Database }).db.prepare('UPDATE api_tokens SET expires_at = 1 WHERE hash = ?').run(hashToken(PROVISION));
    }],
    ['its account is deactivated', (st: ReturnType<typeof rig>['store']) => st.setUserActive('local:client-provisioner', false)],
    ['its account becomes an admin', (st: ReturnType<typeof rig>['store']) => st.setUserAdmin('local:client-provisioner', true)],
  ])('writes nothing when %s while the request is in flight', async (_when, change) => {
    const r = rig();
    const provisionAccount = r.store.provisionAccount.bind(r.store);
    r.store.provisionAccount = (...args) => {
      change(r.store);
      return provisionAccount(...args);
    };
    const res = await r.provision({ username: 'na-late' });
    expect(res.status).toBe(401);
    expect(() => r.store.getUser('local:na-late')).toThrow();
  });

  it('refuses an expiry that is over once stored in whole seconds', () => {
    const now = Date.parse('2026-12-06T12:00:00.100Z');
    expect(() => parseTokenPolicy('2026-12-06T12:00:00.900Z', ['read', 'write'], undefined, now)).toThrow('expires_at must be a valid future timestamp');
    expect(parseTokenPolicy('2026-12-06T12:00:01.900Z', ['read', 'write'], undefined, now).expiresAt).toEqual(new Date('2026-12-06T12:00:01.000Z'));
  });

  it('leaves no account behind when the token cannot be stored', async () => {
    const r = rig();
    const createToken = r.store.createToken.bind(r.store);
    r.store.createToken = () => {
      throw new Error('disk full');
    };
    expect((await r.provision({ username: 'na-half' })).status).toBe(500);
    r.store.createToken = createToken;
    expect(() => r.store.getUser('local:na-half')).toThrow();
    expect((await r.provision({ username: 'na-half' })).status).toBe(201);
  });

  it('cannot be requested through the API, alone or combined', async () => {
    const r = rig();
    for (const scopes of [['provision'], ['read', 'provision']]) {
      expect((await r.call('POST', '/api/tokens', PLAIN, { name: 'x', scopes })).status).toBe(400);
      expect((await r.call('POST', '/api/admin/users/local:client-provisioner/tokens', ADMIN, { name: 'x', scopes })).status).toBe(400);
    }
    expect(r.store.listTokens('local:client-provisioner').map((t) => t.name).sort()).toEqual(['plain', 'provision']);
  });

  it('parses only when allowed and only alone', () => {
    expect(parseTokenScopes(['provision'], true)).toEqual(['provision']);
    expect(parseTokenScopes('provision', true)).toEqual(['provision']);
    expect(() => parseTokenScopes(['provision'])).toThrow(TokenPolicyError);
    expect(() => parseTokenScopes(['read', 'provision'], true)).toThrow(TokenPolicyError);
    expect(() => parseTokenScopes(['provision', 'read'], true)).toThrow(TokenPolicyError);
    expect(() => parseTokenScopes('provision,write', true)).toThrow(TokenPolicyError);
    expect(() => parseTokenPolicy('never', 'provision')).toThrow(TokenPolicyError);
  });
});
