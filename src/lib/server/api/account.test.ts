// Port of internal/api/account_test.go.
import { describe, expect, it } from 'vitest';
import { ALICE_U1, call, json, jsonInit, newTestApp } from '../../../../test/helpers';
import { anonymous } from '#lib/server/auth/identity.ts';
import { createAPIToken, hashToken } from '#lib/server/auth/token.ts';
import type { Store } from '#lib/server/storage/index.ts';
import type { AdminTokenResp, MintTokenResp } from './admin';
import type { MeResp } from './view';

/** Registers the u1/alice identity the tests inject, so self-service routes have a real user row. */
function seedSelf(st: Store) {
  st.upsertUser({ id: 'u1', username: 'alice', name: 'Alice' });
}

const lookupOk = (st: Store, hash: string) => {
  try {
    return st.lookupToken(hash);
  } catch {
    return null;
  }
};

describe('account', () => {
  it('TestSelfTokenLifecycle', async () => {
    const { store } = newTestApp();
    seedSelf(store);
    // Mint.
    let rec = await call('POST', '/api/tokens', jsonInit({ name: 'cli' }, ALICE_U1));
    expect(rec.status, 'mint').toBe(201);
    const mint = await json<MintTokenResp>(rec);
    expect(mint.token !== '' && mint.user_id === 'u1', `bad mint resp: ${JSON.stringify(mint)}`).toBe(true);
    // The minted token resolves to u1.
    expect(lookupOk(store, hashToken(mint.token))?.userId, "minted token doesn't resolve to u1").toBe('u1');
    // List shows exactly the one token, never the raw value.
    rec = await call('GET', '/api/tokens', { identity: ALICE_U1 });
    expect(rec.status, 'list').toBe(200);
    const list = await json<{ tokens: AdminTokenResp[] }>(rec);
    expect(list.tokens.length === 1 && list.tokens[0].hash === mint.hash, `list mismatch: ${JSON.stringify(list.tokens)}`).toBe(true);
    // Revoke, then it's gone and no longer authenticates.
    rec = await call('DELETE', '/api/tokens/' + mint.hash, { identity: ALICE_U1 });
    expect(rec.status, 'revoke').toBe(204);
    expect(lookupOk(store, hashToken(mint.token)), 'revoked token still resolves').toBeNull();
  });

  it('TestMintSelfTokenMalformedBody', async () => {
    const { store } = newTestApp();
    seedSelf(store);
    // A present-but-malformed body must be rejected, not silently defaulted.
    let rec = await call('POST', '/api/tokens', { body: '{not json', headers: { 'Content-Type': 'application/json' }, identity: ALICE_U1 });
    expect(rec.status, 'malformed mint body').toBe(400);
    // A genuinely empty body still mints (name defaults).
    rec = await call('POST', '/api/tokens', { identity: ALICE_U1 });
    expect(rec.status, 'empty mint body').toBe(201);
    expect((await json<MintTokenResp>(rec)).name).toBe('account');
  });

  it('TestSelfTokenRevokeScopedToCaller', async () => {
    const { store } = newTestApp();
    seedSelf(store);
    // A second user with a token the caller (u1) must NOT be able to revoke.
    store.upsertUser({ id: 'u2', username: 'bob' });
    createAPIToken(store, 'u2', 'bobs', 'bob-secret-token-1234567890');
    const bobHash = hashToken('bob-secret-token-1234567890');
    const rec = await call('DELETE', '/api/tokens/' + bobHash, { identity: ALICE_U1 });
    expect(rec.status, 'cross-user revoke').toBe(404);
    expect(lookupOk(store, bobHash), "bob's token was revoked by another user").not.toBeNull();
  });

  it('TestUpdateSelfName', async () => {
    const { store } = newTestApp();
    seedSelf(store);
    let rec = await call('PATCH', '/api/me', jsonInit({ name: 'Alice Cooper' }, ALICE_U1));
    expect(rec.status, 'update').toBe(200);
    const me = await json<MeResp>(rec);
    expect(me.authenticated && me.name === 'Alice Cooper', `bad resp: ${JSON.stringify(me)}`).toBe(true);
    expect(store.getUser('u1').name, 'name not persisted').toBe('Alice Cooper');
    // Empty name is rejected.
    rec = await call('PATCH', '/api/me', jsonInit({ name: '   ' }, ALICE_U1));
    expect(rec.status, 'empty name').toBe(400);
  });

  // No identity (dev open mode): the self-service routes fail closed with 401.
  it('TestAccountRequiresAuth', async () => {
    newTestApp();
    for (const [method, path] of [
      ['GET', '/api/tokens'],
      ['POST', '/api/tokens'],
      ['DELETE', '/api/tokens/deadbeef'],
      ['PATCH', '/api/me'],
    ]) {
      const rec = await call(method, path, { body: '{}', headers: { 'Content-Type': 'application/json' }, identity: anonymous() });
      expect(rec.status, `${method} ${path}`).toBe(401);
      expect(rec.headers.get('www-authenticate')).toBe('Bearer realm="paste", error="invalid_token"');
      expect(await rec.text()).toBe('{"error":"unauthorized"}\n');
    }
  });
});
