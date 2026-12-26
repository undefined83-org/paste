// Port of internal/storage/storage_test.go.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { newStore, sleep } from './testutil';
import {
  ExpiredError,
  NotFoundError,
  Store,
  USER_SOURCE_GITLAB,
  USER_SOURCE_LOCAL,
  canAccess,
  isActive,
  type PasteInput,
  type Visibility,
} from './index';

describe('storage', () => {
  it('TestReadyChecksDatabaseAndContentDirectories', () => {
    const s = newStore();
    expect(() => s.ready(), 'healthy store not ready').not.toThrow();

    const moved = s.blobDir + '.unavailable';
    fs.renameSync(s.blobDir, moved);
    expect(() => s.ready(), 'missing blob directory reported ready').toThrow();
    fs.renameSync(moved, s.blobDir);

    s.close();
    expect(() => s.ready(), 'closed SQLite database reported ready').toThrow();
  });

  it('TestPasteRoundTrip', async () => {
    const s = newStore();
    const body = 'hello world';
    const w = s.putBlob('abc12345', body);
    s.createPaste({ id: 'abc12345', kind: 'text', contentType: 'text/plain', size: body.length, language: 'txt', blobRef: w.ref });

    const got = s.getPaste('abc12345');
    expect(got.kind === 'text' && got.size === body.length, `metadata mismatch: ${JSON.stringify(got)}`).toBe(true);

    const f = s.openBlob('abc12345');
    try {
      expect(f.readAll().toString()).toBe(body);
    } finally {
      f.close();
    }

    await s.deletePaste('abc12345');
    expect(() => s.getPaste('abc12345')).toThrow(NotFoundError);
  });

  it('TestExpiry', async () => {
    const s = newStore();
    const past = new Date(Date.now() - 3600_000);
    const p: PasteInput = { id: 'expired1', kind: 'text', size: 1, expiresAt: past };
    p.blobRef = s.putBlob(p.id, 'x').ref;
    s.createPaste(p);
    expect(() => s.getPaste('expired1')).toThrow(ExpiredError);

    const n = await s.purgeExpired();
    expect(n, `expected 1 purged, got ${n}`).toBe(1);
    expect(() => s.getPaste('expired1')).toThrow(NotFoundError);
  });

  it('TestList', async () => {
    const s = newStore();
    for (const id of ['id111111', 'id222222', 'id333333']) {
      const w = s.putBlob(id, 'x');
      s.createPaste({ id, kind: 'text', size: 1, ownerId: 'u1', blobRef: w.ref });
      await sleep(1); // ensure distinct created_at
    }
    const out = s.listPastes({ ownerId: 'u1', limit: 10 });
    expect(out.length).toBe(3);
  });

  it('TestUserUpsertAndToken', () => {
    const s = newStore();
    const u = { id: '1', username: 'alice', email: 'a@b', name: 'Alice' };
    s.upsertUser(u);
    u.email = 'alice@example.com';
    s.upsertUser(u); // re-upsert with new email should not fail
    expect(s.getUser('1').email).toBe('alice@example.com');

    s.createToken('hash1', '1', 'laptop');
    const tok = s.lookupToken('hash1');
    expect(tok.userId).toBe('1');
    expect(s.listTokens('1').length).toBe(1);
    s.deleteToken('hash1', '1');
  });

  it('TestEnsureLocalAdminIdempotent', () => {
    const s = newStore();
    const u1 = s.ensureLocalAdmin('local-admin', 'Local Admin');
    expect(u1.isAdmin && u1.source === USER_SOURCE_LOCAL && u1.id === 'local:local-admin', `unexpected first ensure: ${JSON.stringify(u1)}`).toBe(true);
    const u2 = s.ensureLocalAdmin('local-admin', 'Local Admin');
    expect(u2.id).toBe(u1.id);
    expect(s.listUsers().length).toBe(1);
  });

  it('TestEnsureLocalAdminReassertsAdmin', () => {
    const s = newStore();
    const u = s.ensureLocalAdmin('local-admin', 'Local Admin');
    s.setUserAdmin(u.id, false);
    const u2 = s.ensureLocalAdmin('local-admin', 'Local Admin');
    expect(u2.isAdmin).toBe(true);
  });

  it('TestCreateLocalUserRequiresLocalPrefix', () => {
    const s = newStore();
    expect(() => s.createLocalUser({ id: '12345', username: 'alice' })).toThrow();
  });

  it('TestGetUserByUsername', () => {
    const s = newStore();
    s.ensureLocalAdmin('bot', 'Bot');
    expect(s.getUserByUsername('bot').id).toBe('local:bot');
    expect(() => s.getUserByUsername('nobody')).toThrow(NotFoundError);
  });

  it('TestSetUserActiveLifecycle', () => {
    const s = newStore();
    const u = s.ensureLocalAdmin('bot', 'Bot');
    expect(isActive(u), 'new user should be active').toBe(true);

    s.setUserActive(u.id, false);
    let got = s.getUser(u.id);
    expect(!isActive(got) && got.deactivatedAt !== null).toBe(true);

    s.setUserActive(u.id, true);
    got = s.getUser(u.id);
    expect(isActive(got) && got.deactivatedAt === null).toBe(true);

    expect(() => s.setUserActive('local:nobody', false)).toThrow(NotFoundError);
  });

  it('TestUpsertPreservesDeactivation', () => {
    const s = newStore();
    s.upsertUser({ id: '42', username: 'oauthy', name: 'Old', source: USER_SOURCE_GITLAB });
    s.setUserActive('42', false);
    s.upsertUser({ id: '42', username: 'oauthy', name: 'New Name', source: USER_SOURCE_GITLAB });
    const got = s.getUser('42');
    expect(isActive(got), 're-login must not reactivate a deactivated user').toBe(false);
    expect(got.name).toBe('New Name');
  });

  it('TestEnsureTokenForUserIdempotent', () => {
    const s = newStore();
    const u = s.ensureLocalAdmin('local-admin', 'Admin');
    expect(s.ensureTokenForUser('deadbeef', u.id, 'bootstrap'), 'first insert should report created=true').toBe(true);
    expect(s.ensureTokenForUser('deadbeef', u.id, 'bootstrap'), 'second insert should report created=false').toBe(false);
    expect(s.userHasAnyToken(u.id)).toBe(true);
  });

  it('TestUpsertUserDoesNotResetIsAdmin', () => {
    const s = newStore();
    s.upsertUser({ id: '42', username: 'gluser', isAdmin: true, source: USER_SOURCE_GITLAB });
    s.upsertUser({ id: '42', username: 'gluser', email: 'g@example.com' });
    const got = s.getUser('42');
    expect(got.isAdmin, 'UpsertUser must not reset is_admin on conflict').toBe(true);
    expect(got.email).toBe('g@example.com');
  });

  it('TestVisibilityRoundTripAndAccess', () => {
    const s = newStore();
    const seed = (id: string, vis: Visibility, owner: string) => {
      const w = s.putBlob(id, 'body of ' + id);
      s.createPaste({ id, kind: 'text', contentType: 'text/plain', size: ('body of ' + id).length, visibility: vis, ownerId: owner, blobRef: w.ref });
    };
    seed('pubpaste', 'public', 'alice');
    seed('ulipaste', 'unlisted', 'alice');
    seed('prvpaste', 'private', 'alice');

    for (const [id, want] of [['pubpaste', 'public'], ['ulipaste', 'unlisted'], ['prvpaste', 'private']] as const) {
      expect(s.getPaste(id).visibility, id).toBe(want);
    }

    // Empty/unknown visibility normalises to unlisted at scan time.
    const emptyVis: PasteInput = { id: 'novis001', kind: 'text', size: 0 };
    emptyVis.blobRef = s.putBlob(emptyVis.id, '').ref;
    s.createPaste(emptyVis);
    expect(s.getPaste(emptyVis.id).visibility).toBe('unlisted');

    const matrix: [string, string, boolean][] = [
      ['pubpaste', '', true], ['pubpaste', 'alice', true], ['pubpaste', 'bob', true],
      ['ulipaste', '', true], ['ulipaste', 'alice', true], ['ulipaste', 'bob', true],
      ['prvpaste', '', false], ['prvpaste', 'alice', true], ['prvpaste', 'bob', false],
    ];
    for (const [paste, viewer, want] of matrix) {
      expect(canAccess(s.getPaste(paste), viewer), `CanAccess(paste=${paste}, viewer=${viewer})`).toBe(want);
    }

    const pub = s.listPastes({ visibility: 'public' });
    expect(pub.length === 1 && pub[0].id === 'pubpaste', `public list = ${JSON.stringify(pub)}`).toBe(true);
  });

  it('TestSearchPastes', async () => {
    const s = newStore();
    const mk = (id: string, fn: string, body: string, vis: Visibility, owner: string) => {
      const w = s.putBlob(id, body);
      s.createPaste({
        id, kind: 'text', filename: fn, size: body.length, visibility: vis,
        ownerId: owner, ownerName: owner, blobRef: w.ref,
      });
    };
    mk('idgoclnt', 'go-client.md', 'How to write a Go client for paste.', 'public', 'alice');
    mk('idmcpsrv', 'mcp-server.md', 'Building an MCP server is straightforward.', 'public', 'alice');
    mk('idsecret', 'secret_go.txt', 'private bodyonly notes for alice', 'private', 'alice');
    mk('idbobpub', 'bob-mcp.md', 'An MCP design for agents.', 'public', 'bob');

    // Matches caller's own filename or ID only; never other users' public pastes.
    let hits = s.searchPastes('mcp', 'alice', 10);
    expect(hits.map((p) => p.id)).toEqual(['idmcpsrv']);

    // Matches owner's private and public pastes by filename.
    hits = s.searchPastes('go', 'alice', 10);
    expect(new Set(hits.map((p) => p.id))).toEqual(new Set(['idgoclnt', 'idsecret']));

    // Matches owner's paste by ID substring.
    expect(s.searchPastes('idsec', 'alice', 10).map((p) => p.id)).toEqual(['idsecret']);

    // Never matches paste body text, even for the owner.
    expect(s.searchPastes('bodyonly', 'alice', 10)).toEqual([]);
    expect(s.searchPastes('straightforward', 'alice', 10)).toEqual([]);

    // Never leaks Alice's pastes to Bob or anonymous callers.
    expect(s.searchPastes('go', 'bob', 10)).toEqual([]);
    expect(s.searchPastes('go', '', 10)).toEqual([]);

    // Escapes LIKE wildcards (% and _).
    expect(s.searchPastes('%', 'alice', 10)).toEqual([]);
    expect(s.searchPastes('secret_go', 'alice', 10).map((p) => p.id)).toEqual(['idsecret']);
    expect(s.searchPastes('secretXgo', 'alice', 10)).toEqual([]);

    // Empty / whitespace query returns nothing.
    expect(s.searchPastes('   ', 'alice', 10)).toEqual([]);

    // listPastes supports owner-scoped query + kind and refuses unscoped query.
    expect(s.listPastes({ ownerId: 'alice', query: 'go', kind: 'text' }).map((p) => p.id).sort()).toEqual([
      'idgoclnt',
      'idsecret',
    ]);
    expect(s.listPastes({ ownerId: 'alice', query: 'go', kind: 'image' })).toEqual([]);
    expect(s.listPastes({ query: 'go' })).toEqual([]);

    // Deleted paste no longer appears.
    await s.deletePaste('idgoclnt');
    expect(s.searchPastes('go-client', 'alice', 10)).toEqual([]);
  });

  it('migrate drops legacy pastes_fts table and delete trigger on startup (paste#40)', () => {
    const s1 = newStore();
    const dir = path.dirname(s1.blobDir);
    type RawDb = { exec: (sql: string) => void; prepare: (sql: string) => { all: () => { name: string }[] } };
    const db = (s1 as unknown as { db: RawDb }).db;
    db.exec(`CREATE VIRTUAL TABLE pastes_fts USING fts5(id UNINDEXED, filename, content);`);
    db.exec(
      `CREATE TRIGGER pastes_fts_after_delete AFTER DELETE ON pastes ` +
        `BEGIN DELETE FROM pastes_fts WHERE id = old.id; END;`,
    );
    s1.close();

    const s2 = Store.open(dir);
    const db2 = (s2 as unknown as { db: RawDb }).db;
    const objects = db2.prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'pastes_fts%'`).all();
    expect(objects).toEqual([]);
    s2.close();
  });

  it('warm reads the database without FTS and leaves metadata search working (paste#52, paste#40)', () => {
    const s = newStore();
    const w = s.putBlob('idwarm01', 'warm body');
    s.createPaste({
      id: 'idwarm01', kind: 'text', filename: 'warm.md', size: 9, visibility: 'public',
      ownerId: 'alice', ownerName: 'alice', blobRef: w.ref,
    });
    expect(s.warm()).toBeGreaterThan(0);
    expect(s.searchPastes('warm', 'alice', 10).map((p) => p.id)).toEqual(['idwarm01']);
    expect(s.searchPastes('warm', '', 10)).toEqual([]);
  });

  it('TestLocalAgentsSurviveReboot', () => {
    // Regression guard for the retired AbsorbLegacyLocalAgents migration:
    // per-agent local:* users must survive a simulated reboot.
    const s = newStore();
    s.upsertUser({ id: '1234', username: 'alice-k', source: USER_SOURCE_GITLAB });
    s.ensureLocalAdmin('local-admin', 'Local Admin');
    for (const u of ['local:v3-lead', 'local:v3-devops']) {
      s.createLocalUser({ id: u, username: u.replace(/^local:/, '') });
      s.createToken('hash-' + u, u, 'tok-' + u);
    }
    const w = s.putBlob('agentpst', 'body');
    s.createPaste({ id: 'agentpst', kind: 'text', contentType: 'text/plain', size: 4, ownerId: 'local:v3-lead', ownerName: 'v3-lead', blobRef: w.ref });

    // Reboot: replay the boot-time storage mutations that touch users.
    s.ensureLocalAdmin('local-admin', 'Local Admin');

    for (const u of ['local:v3-lead', 'local:v3-devops']) {
      expect(() => s.getUser(u), `agent ${u} must survive reboot`).not.toThrow();
      expect(s.lookupToken('hash-' + u).userId, `token for ${u} reassigned`).toBe(u);
    }
    expect(s.getPaste('agentpst').ownerId).toBe('local:v3-lead');
  });

  it('TestLocalAdminKeepsBootstrapTokenAcrossReboot', () => {
    const s = newStore();
    s.upsertUser({ id: '1234', username: 'alice-k', source: USER_SOURCE_GITLAB });
    const admin = s.ensureLocalAdmin('local-admin', 'Local Admin');
    expect(admin.isAdmin, 'local-admin must be is_admin=1').toBe(true);

    const bootHash = 'hash-bootstrap';
    expect(s.ensureTokenForUser(bootHash, admin.id, 'bootstrap'), 'bootstrap token should be newly created').toBe(true);

    s.ensureLocalAdmin('local-admin', 'Local Admin');
    expect(s.userHasAnyToken(admin.id), 'admin lost its token across reboot').toBe(true);
    expect(s.lookupToken(bootHash).userId).toBe(admin.id);
    expect(s.getUser(admin.id).isAdmin, 'admin lost is_admin across reboot').toBe(true);
  });

  // ---- port checks (not in Go tests) ----
  it('times round-trip as unix seconds; createPaste conflict; lookupToken touches last_used', () => {
    const s = newStore();
    const created = new Date('2026-01-02T03:04:05.678Z');
    const exp = new Date(Date.now() + 86400_000);
    const w = s.putBlob('timeid01', 'x');
    s.createPaste({ id: 'timeid01', kind: 'text', size: 1, createdAt: created, expiresAt: exp, blobRef: w.ref });
    const p = s.getPaste('timeid01');
    expect(p.createdAt.toISOString()).toBe('2026-01-02T03:04:05.000Z');
    expect(p.expiresAt!.getTime()).toBe(Math.floor(exp.getTime() / 1000) * 1000);
    expect(p.updatedAt).toBeNull();
    expect(() => s.createPaste({ id: 'timeid01', kind: 'text', size: 1, blobRef: w.ref })).toThrow('storage: id already taken');
    expect(() => s.createPaste({ id: 'noref', kind: 'text', size: 1 })).toThrow('storage: CreatePaste requires BlobRef from PutBlob');

    s.upsertUser({ id: '9', username: 'u9' });
    s.createToken('h9', '9', 'n');
    expect(s.lookupToken('h9').lastUsed).toBeNull();
    expect(s.lookupToken('h9').lastUsed).not.toBeNull();
    expect(s.userStats('9')).toEqual({ pasteCount: 0, bytesUsed: 0, tokenCount: 1 });
    expect(s.userStats('')).toEqual({ pasteCount: 0, bytesUsed: 0, tokenCount: 0 });
  });

  it('lookupToken rewrites last_used at most once a minute (paste#11)', () => {
    const s = newStore();
    s.upsertUser({ id: '9', username: 'u9' });
    s.createToken('h9', '9', 'n');
    s.lookupToken('h9');
    const db = (s as unknown as { db: { prepare: (q: string) => { run: (...a: unknown[]) => unknown; get: (...a: unknown[]) => { last_used: number } } } }).db;
    const set = (t: number) => db.prepare('UPDATE api_tokens SET last_used = ? WHERE hash = ?').run(t, 'h9');
    const read = () => db.prepare('SELECT last_used FROM api_tokens WHERE hash = ?').get('h9').last_used;
    const now = Math.floor(Date.now() / 1000);
    set(now - 30);
    s.lookupToken('h9');
    expect(read()).toBe(now - 30);
    set(now - 120);
    s.lookupToken('h9');
    expect(read()).toBeGreaterThanOrEqual(now);
  });

  it('expired getPaste carries the paste on the error', () => {
    const s = newStore();
    const w = s.putBlob('expcarry', 'x');
    s.createPaste({ id: 'expcarry', kind: 'text', size: 1, ownerId: 'o', expiresAt: new Date(Date.now() - 5000), blobRef: w.ref });
    try {
      s.getPaste('expcarry');
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ExpiredError);
      expect((e as ExpiredError).paste.ownerId).toBe('o');
    }
    expect(s.listPastes({})).toEqual([]);
  });

  it('putBlobStream honours limit like io.LimitReader', async () => {
    const s = newStore();
    async function* gen() {
      yield Buffer.from('hello ');
      yield Buffer.from('world');
    }
    const w = await s.putBlobStream('strm0001', gen(), 8);
    expect(w.size).toBe(8);
    s.createPaste({ id: 'strm0001', kind: 'text', size: w.size, blobRef: w.ref });
    const f = s.openBlob('strm0001');
    expect(f.readAll().toString()).toBe('hello wo');
    f.close();
    const w2 = await s.putBlobStream('strm0002', new Blob(['abc']).stream());
    expect(w2.size).toBe(3);
  });
});
