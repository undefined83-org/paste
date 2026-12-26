// Port of internal/api/admin_test.go. The Go rig mounted the admin routes
// behind the real Inject + RequireAuthAPI + RequireAdmin chain; here the
// requests go through the real hooks pipeline (identity injection + the
// central 'admin' gate) before reaching the +server.ts handlers.
import { describe, expect, it } from 'vitest';
import { callPipeline, json, newTestApp } from '../../../../test/helpers';
import { createAPIToken, hashToken } from '#lib/server/auth/token.ts';
import { Middleware } from '#lib/server/auth/middleware.ts';
import { authenticated, type Identity } from '#lib/server/auth/identity.ts';
import { isActive, type Store } from '#lib/server/storage/index.ts';
import type { AdminTokenResp, AdminUserResp, MintTokenResp } from './admin';

const ADMIN_TOKEN = 'admin-secret-1234567890';
const USER_TOKEN = 'user-secret-1234567890';

function newAdminTestRig() {
  // OAuth "enabled" doesn't matter for admin routes: they are always gated.
  const a = newTestApp();
  const st = a.store;
  const admin = st.ensureLocalAdmin('local-admin', 'Local Admin');
  createAPIToken(st, admin.id, 'admin', ADMIN_TOKEN, { expiresAt: null, scopes: ['read', 'write'] });
  // Regular user, no admin flag.
  st.createLocalUser({ id: 'local:regular', username: 'regular', isAdmin: false });
  createAPIToken(st, 'local:regular', 'user', USER_TOKEN);
  const doReq = (method: string, path: string, token: string, body?: unknown) => {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers['Authorization'] = 'Bearer ' + token;
    return callPipeline(method, path, { body: body === undefined ? null : JSON.stringify(body), headers });
  };
  return { store: st, do: doReq, adminToken: ADMIN_TOKEN, userToken: USER_TOKEN, app: a };
}

/** Resolve a bearer token through the real identity resolution (Go injectIdentity via Inject). */
async function injectIdentity(app: ReturnType<typeof newTestApp>, raw: string): Promise<[Identity, boolean]> {
  const mw = new Middleware({ sessions: app.sessions, store: app.store, oauthEnabled: false, resourceMetadataUrl: '' });
  const req = new Request('http://test.local/', { headers: { Authorization: 'Bearer ' + raw } });
  const id = await mw.identityFromRequest(req);
  return [id, authenticated(id)];
}

/** Go lookupIdentity: the pre-lifecycle token → user resolution path. */
function lookupIdentity(st: Store, raw: string): [{ userId: string; username: string; isAdmin: boolean } | null, boolean] {
  try {
    const tok = st.lookupToken(hashToken(raw));
    const u = st.getUser(tok.userId);
    return [{ userId: u.id, username: u.username, isAdmin: u.isAdmin }, true];
  } catch {
    return [null, false];
  }
}

describe('admin', () => {
  it('TestAdminListUsersRequiresAuth', async () => {
    const r = newAdminTestRig();
    const rec = await r.do('GET', '/api/admin/users', '');
    expect(rec.status, 'no token').toBe(401);
    expect(rec.headers.get('www-authenticate'), 'expected WWW-Authenticate header on 401').not.toBe(null);
    expect(rec.headers.get('www-authenticate')).not.toBe('');
  });

  it('TestAdminListUsersRejectsNonAdmin', async () => {
    const r = newAdminTestRig();
    const rec = await r.do('GET', '/api/admin/users', r.userToken);
    expect(rec.status, 'non-admin').toBe(403);
  });

  it('TestAdminListUsersAllowsAdmin', async () => {
    const r = newAdminTestRig();
    const rec = await r.do('GET', '/api/admin/users', r.adminToken);
    expect(rec.status, 'admin').toBe(200);
    const resp = await json<{ users: AdminUserResp[] }>(rec);
    expect(resp.users.length).toBe(2);
  });

  it('TestAdminCreateUserAndMintToken', async () => {
    const r = newAdminTestRig();
    const body = { username: 'cowork-bot', name: 'Cowork Bot' };
    let rec = await r.do('POST', '/api/admin/users', r.adminToken, body);
    expect(rec.status, 'create').toBe(201);
    const created = await json<AdminUserResp>(rec);
    expect(created.id === 'local:cowork-bot' && created.username === 'cowork-bot', `bad created: ${JSON.stringify(created)}`).toBe(true);

    // Re-create same user: must be 200 idempotent, not 4xx.
    rec = await r.do('POST', '/api/admin/users', r.adminToken, body);
    expect(rec.status, 'idempotent create').toBe(200);

    // Mint a token for the new user.
    rec = await r.do('POST', '/api/admin/users/local:cowork-bot/tokens', r.adminToken, { name: 'agent-2026-05' });
    expect(rec.status, 'mint').toBe(201);
    const mint = await json<MintTokenResp>(rec);
    expect(mint.token !== '' && mint.token.length >= 20, `expected raw token in response, got ${mint.token}`).toBe(true);
    expect(mint.user_id, 'bad user_id').toBe('local:cowork-bot');

    // The minted token actually authenticates as the new user.
    const [id, ok] = lookupIdentity(r.store, mint.token);
    expect(ok && id!.userId === 'local:cowork-bot', "minted token doesn't authenticate").toBe(true);

    // List tokens — should show one.
    rec = await r.do('GET', '/api/admin/users/local:cowork-bot/tokens', r.adminToken);
    expect(rec.status, 'list tokens').toBe(200);
    const toklist = await json<{ tokens: AdminTokenResp[] }>(rec);
    expect(toklist.tokens.length).toBe(1);

    // Revoke it and confirm it no longer authenticates.
    rec = await r.do('DELETE', '/api/admin/users/local:cowork-bot/tokens/' + mint.hash, r.adminToken);
    expect(rec.status, 'revoke').toBe(204);
    expect(lookupIdentity(r.store, mint.token)[1], 'revoked token still authenticates').toBe(false);
  });

  it('TestAdminCreateUserValidatesUsername', async () => {
    const r = newAdminTestRig();
    for (const bad of ['', 'UPPER', 'with space', 'with/slash', '-startsdash', 'way-too-long-username-that-exceeds-the-32-char-cap']) {
      const rec = await r.do('POST', '/api/admin/users', r.adminToken, { username: bad });
      expect(rec.status, `username ${JSON.stringify(bad)}`).toBe(400);
    }
  });

  it('TestAdminMintTokenUnknownUser404', async () => {
    const r = newAdminTestRig();
    const rec = await r.do('POST', '/api/admin/users/local:nobody/tokens', r.adminToken);
    expect(rec.status, 'expected 404 for unknown user').toBe(404);
  });

  it('TestAdminDeactivateReactivate', async () => {
    const r = newAdminTestRig();
    // Deactivate the regular user → 200, resp reflects inactive state.
    let rec = await r.do('POST', '/api/admin/users/local:regular/deactivate', r.adminToken);
    expect(rec.status, 'deactivate').toBe(200);
    const resp = await json<AdminUserResp>(rec);
    expect(!resp.active && resp.deactivated_at !== undefined, `expected inactive resp, got ${JSON.stringify(resp)}`).toBe(true);

    // The deactivated user's bearer token is now inert at the middleware.
    expect((await injectIdentity(r.app, r.userToken))[1], "deactivated user's token still authenticates through Inject").toBe(false);

    // Reactivate → 200, active again, token works once more.
    rec = await r.do('POST', '/api/admin/users/local:regular/reactivate', r.adminToken);
    expect(rec.status, 'reactivate').toBe(200);
    const back = await json<AdminUserResp>(rec); // deactivated_at omitted (omitempty) when nil
    expect(back.active && back.deactivated_at === undefined, `expected active resp, got ${JSON.stringify(back)}`).toBe(true);
    const [id, ok] = await injectIdentity(r.app, r.userToken);
    expect(ok && id.userId === 'local:regular', 'reactivated token should authenticate again').toBe(true);
  });

  it('TestAdminDeactivateUnknownUser404', async () => {
    const r = newAdminTestRig();
    const rec = await r.do('POST', '/api/admin/users/local:nobody/deactivate', r.adminToken);
    expect(rec.status).toBe(404);
  });

  it('TestAdminCannotDeactivateSelf', async () => {
    const r = newAdminTestRig();
    const rec = await r.do('POST', '/api/admin/users/local:local-admin/deactivate', r.adminToken);
    expect(rec.status, 'self-deactivate').toBe(400);
    // The admin must still be active after the refused self-lockout.
    expect(isActive(r.store.getUser('local:local-admin')), 'admin was deactivated despite the self-lockout guard').toBe(true);
  });

  it('TestAdminDeactivateRejectsNonAdmin', async () => {
    const r = newAdminTestRig();
    const rec = await r.do('POST', '/api/admin/users/local:regular/deactivate', r.userToken);
    expect(rec.status, 'non-admin').toBe(403);
  });
});
