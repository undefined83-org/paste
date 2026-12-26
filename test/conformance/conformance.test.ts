// Black-box conformance suite for the paste HTTP surface: REST API, raw and
// attachment routes, admin API, self-service account API, /mcp and the
// protected-resource metadata document.
//
// It talks to a running server over HTTP and nothing else, so the same suite
// runs against the Go server (which defines the truth) and the SvelteKit
// build. Easiest entry point, which starts the server with a fresh DATA_DIR:
//
//   node test/conformance/run.mjs --target go --record   # (re)write golden/ from Go
//   node test/conformance/run.mjs --target go            # Go against its own goldens
//   node test/conformance/run.mjs --target ts            # npm run build first
//
// Or against any server you started yourself (OAuth must be configured, fake
// credentials are fine; the admin token belongs to the local admin):
//
//   CONFORMANCE_BASE_URL=http://127.0.0.1:8080 CONFORMANCE_ADMIN_TOKEN=... npx vitest run test/conformance
//
// (Not BASE_URL: vitest overwrites process.env.BASE_URL with Vite's base "/".)
//
// Each call with a `snap` name is normalised (ids, tokens, timestamps, base
// URL, per-run usernames) and diffed against golden/<snap>.json. Without
// CONFORMANCE_BASE_URL the suite is skipped, so `npm test` stays hermetic.
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  ADMIN_TOKEN, BASE_URL, MP4, PNG, call, checkSnap, mcp, mismatches, multipart, norm, sha256, snapshot, suffix, tool,
} from './harness';

const sfx = suffix();
const ALICE = `alice-${sfx}`;
const BOB = `bob-${sfx}`;
const WORD = `uniqword${sfx}`;
const SLUG = `conf-${sfx}`;
const MCP_SLUG = `mcp-${sfx}`;

interface NamedItem { id?: string; name?: string }
interface PasteItem { id: string; created_at: string }
interface PasteList { pastes: PasteItem[]; [k: string]: unknown }
interface UserItem { id: string; username: string }
interface TokenItem { hash: string }
interface AttachmentItem { name: string }
interface ToolItem { name: string }
interface McpContentItem { text: unknown; [k: string]: unknown }
interface McpPasteListResp {
  result: { content: McpContentItem[]; structuredContent: { pastes: PasteItem[] }; [k: string]: unknown };
  [k: string]: unknown;
}

const byId = (a: NamedItem, b: NamedItem) => String(norm.str(a.id ?? a.name ?? '')).localeCompare(String(norm.str(b.id ?? b.name ?? '')));
const onlyKnown = (ids: Set<string>) => (j: PasteList) => ({ ...j, pastes: j.pastes.filter((p: PasteItem) => ids.has(p.id)).sort(byId) });
const sortPastes = (j: PasteList) => ({ ...j, pastes: [...j.pastes].sort(byId) });

const secs = (s: string) => Date.parse(s) / 1000;

const s: Record<string, any> = {};
const known = new Set<string>();

function reg(id: string, label: string) {
  norm.add(id, label);
  known.add(id);
  s[label] = id;
}

let seen = 0;
afterEach(() => {
  const fresh = mismatches.slice(seen);
  seen = mismatches.length;
  expect(fresh, 'response differs from the Go golden').toEqual([]);
});

describe.skipIf(!BASE_URL)('paste conformance', () => {
  beforeAll(() => {
    if (!ADMIN_TOKEN) throw new Error('CONFORMANCE_ADMIN_TOKEN is required');
    norm.add(ADMIN_TOKEN, 'admin-token');
    norm.add(ALICE, 'alice');
    norm.add(BOB, 'bob');
    norm.add(WORD, 'word');
    norm.add(SLUG, 'slug');
    norm.add(MCP_SLUG, 'mcp-slug');
  });

  describe('public surface', () => {
    it('healthz / readyz', async () => {
      const h = await call('/healthz', { snap: 'health-healthz' });
      expect(h.status).toBe(200);
      expect(h.text).toBe('ok');
      const r = await call('/readyz', { snap: 'health-readyz' });
      expect(r.status).toBe(200);
      expect(r.text).toBe('ok');
    });

    it('protected-resource metadata is public', async () => {
      const r = await call('/.well-known/oauth-protected-resource', { snap: 'wellknown' });
      expect(r.status).toBe(200);
      expect(r.json.resource).toBe(`${BASE_URL}/mcp`);
      expect(r.json.bearer_methods_supported).toEqual(['header']);
      expect(Array.isArray(r.json.authorization_servers)).toBe(true);
    });

    it('unknown path is a 404 page', async () => {
      const r = await call('/no/such/route/here', { snap: 'notfound-route' });
      expect(r.status).toBe(404);
    });
  });

  describe('auth gates', () => {
    const challenge = `Bearer realm="paste", resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource"`;
    const invalid = `Bearer realm="paste", error="invalid_token", resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource"`;

    it('anonymous /api is 401 with an RFC 9728 challenge', async () => {
      const r = await call('/api/pastes', { snap: 'auth-anon-api' });
      expect(r.status).toBe(401);
      expect(r.headers.get('www-authenticate')).toBe(challenge);
      expect(r.text).toBe('unauthorized\n');
    });

    it('a rejected bearer adds error="invalid_token"', async () => {
      const r = await call('/api/pastes', { token: 'not-a-real-token', snap: 'auth-bad-bearer' });
      expect(r.status).toBe(401);
      expect(r.headers.get('www-authenticate')).toBe(invalid);
    });

    it('anonymous /mcp and /api/admin are 401', async () => {
      const m = await mcp(null, { jsonrpc: '2.0', id: 1, method: 'ping' }, 'auth-anon-mcp');
      expect(m.status).toBe(401);
      expect(m.headers.get('www-authenticate')).toBe(challenge);
      const a = await call('/api/admin/users', { snap: 'auth-anon-admin' });
      expect(a.status).toBe(401);
      const p = await call('/api/preview', { json: { content: 'x' }, snap: 'auth-anon-preview' });
      expect(p.status).toBe(401);
      const sl = await call(`/api/slug/${SLUG}`, { method: 'HEAD', snap: 'auth-anon-slug' });
      expect(sl.status).toBe(401);
    });

    it('/api/me answers anonymous and authenticated callers', async () => {
      const anon = await call('/api/me', { snap: 'me-anon' });
      expect(anon.status).toBe(200);
      expect(anon.json).toEqual({ authenticated: false });
      const admin = await call('/api/me', { token: ADMIN_TOKEN, snap: 'me-admin' });
      expect(admin.status).toBe(200);
      expect(admin.json.authenticated).toBe(true);
      expect(admin.json.is_admin).toBe(true);
      s.adminUsername = admin.json.username;
    });
  });

  describe('admin API', () => {
    it('creates local users idempotently', async () => {
      const a = await call('/api/admin/users', { token: ADMIN_TOKEN, json: { username: ALICE, name: 'Alice', email: 'alice@example.test' }, snap: 'admin-create-user' });
      expect(a.status).toBe(201);
      expect(a.json).toMatchObject({ id: `local:${ALICE}`, username: ALICE, name: 'Alice', email: 'alice@example.test', is_admin: false, source: 'local', active: true });
      expect(a.json.deactivated_at).toBeUndefined();
      const again = await call('/api/admin/users', { token: ADMIN_TOKEN, json: { username: ALICE, name: 'Other' }, snap: 'admin-create-user-again' });
      expect(again.status).toBe(200);
      expect(again.json.name).toBe('Alice');
      const b = await call('/api/admin/users', { token: ADMIN_TOKEN, json: { username: BOB }, snap: 'admin-create-user-bob' });
      expect(b.status).toBe(201);
      expect(b.json.name).toBeUndefined();
    });

    it('rejects invalid usernames and bodies', async () => {
      const up = await call('/api/admin/users', { token: ADMIN_TOKEN, json: { username: 'UPPER' }, snap: 'admin-create-user-upper' });
      expect(up.status).toBe(400);
      expect(up.json).toEqual({ error: 'username must be 1-32 chars, lowercase alphanumeric/_/-' });
      const bad = await call('/api/admin/users', { token: ADMIN_TOKEN, body: '{', headers: { 'content-type': 'application/json' }, snap: 'admin-create-user-badjson' });
      expect(bad.status).toBe(400);
      expect(bad.json.error).toMatch(/^invalid json: /);
    });

    it('lists users', async () => {
      const r = await call('/api/admin/users', {
        token: ADMIN_TOKEN, snap: 'admin-list-users',
        shape: (j) => ({ users: j.users.filter((u: UserItem) => u.username === ALICE || u.username === BOB).sort(byId) }),
      });
      expect(r.status).toBe(200);
      expect(r.json.users.some((u: UserItem) => u.id === `local:${ALICE}`)).toBe(true);
    });

    it('mints tokens', async () => {
      const a = await call(`/api/admin/users/local:${ALICE}/tokens`, { token: ADMIN_TOKEN, json: { name: 'conformance', expires_at: new Date(Date.now() + 365 * 86400000).toISOString() } });
      expect(a.status).toBe(201);
      norm.add(a.json.token, 'alice-token');
      norm.add(a.json.hash, 'alice-hash');
      s.alice = a.json.token;
      s.aliceHash = a.json.hash;
      expect(a.json.hash).toBe(sha256(a.json.token));
      expect(a.json.hash).toMatch(/^[0-9a-f]{64}$/);
      const b = await call(`/api/admin/users/local:${BOB}/tokens`, { token: ADMIN_TOKEN, method: 'POST' });
      expect(b.status).toBe(201);
      norm.add(b.json.token, 'bob-token');
      norm.add(b.json.hash, 'bob-hash');
      s.bob = b.json.token;
      s.bobHash = b.json.hash;
      expect(b.json.name).toBe('admin-minted');
      expect(b.json.scopes).toEqual(['read', 'write']);
      expect(Date.parse(b.json.expires_at) - Date.parse(b.json.created_at)).toBe(90 * 86400000);
      expect(Object.keys(b.json).sort()).toEqual(['created_at', 'expires_at', 'hash', 'name', 'scopes', 'token', 'user_id']);
      const unknown = await call('/api/admin/users/local:nobody-here/tokens', { token: ADMIN_TOKEN, method: 'POST', snap: 'admin-mint-unknown' });
      expect(unknown.status).toBe(404);
      expect(unknown.json).toEqual({ error: 'user not found' });
    });

    it('mint response shape', async () => {
      const r = await call(`/api/admin/users/local:${BOB}/tokens`, { token: ADMIN_TOKEN, json: { name: 'shape' } });
      norm.add(r.json.token, 'bob-token-2');
      norm.add(r.json.hash, 'bob-hash-2');
      s.bob2Hash = r.json.hash;
      checkSnap('admin-mint-token', snapshot(r));
      expect(r.json.user_id).toBe(`local:${BOB}`);
    });

    it('non-admin is 403', async () => {
      const r = await call('/api/admin/users', { token: s.alice, snap: 'admin-forbidden' });
      expect(r.status).toBe(403);
      expect(r.text).toBe('forbidden: admin required\n');
    });

    it('lists and revokes tokens', async () => {
      const l = await call(`/api/admin/users/local:${BOB}/tokens`, { token: ADMIN_TOKEN, snap: 'admin-list-tokens', shape: (j) => ({ tokens: [...j.tokens].sort((x: TokenItem, y: TokenItem) => norm.str(x.hash).localeCompare(norm.str(y.hash))) }) });
      expect(l.status).toBe(200);
      expect(l.json.tokens).toHaveLength(2);
      const nf = await call('/api/admin/users/local:nobody-here/tokens', { token: ADMIN_TOKEN, snap: 'admin-list-tokens-unknown' });
      expect(nf.status).toBe(404);
      const del = await call(`/api/admin/users/local:${BOB}/tokens/${s.bob2Hash}`, { token: ADMIN_TOKEN, method: 'DELETE', snap: 'admin-revoke-token' });
      expect(del.status).toBe(204);
      const again = await call(`/api/admin/users/local:${BOB}/tokens/${s.bob2Hash}`, { token: ADMIN_TOKEN, method: 'DELETE', snap: 'admin-revoke-token-again' });
      expect(again.status).toBe(404);
      expect(again.json).toEqual({ error: 'token not found' });
    });

    it('deactivates and reactivates users', async () => {
      const self = await call(`/api/admin/users/local:${s.adminUsername}/deactivate`, { token: ADMIN_TOKEN, method: 'POST', snap: 'admin-deactivate-self' });
      expect(self.status).toBe(400);
      expect(self.json).toEqual({ error: 'cannot deactivate your own account' });
      const d = await call(`/api/admin/users/local:${BOB}/deactivate`, { token: ADMIN_TOKEN, method: 'POST', snap: 'admin-deactivate' });
      expect(d.status).toBe(200);
      expect(d.json.active).toBe(false);
      expect(typeof d.json.deactivated_at).toBe('string');
      const inert = await call('/api/pastes', { token: s.bob, snap: 'admin-deactivated-token' });
      expect(inert.status).toBe(401);
      expect(inert.headers.get('www-authenticate')).toContain('error="invalid_token"');
      const r = await call(`/api/admin/users/local:${BOB}/reactivate`, { token: ADMIN_TOKEN, method: 'POST', snap: 'admin-reactivate' });
      expect(r.status).toBe(200);
      expect(r.json.active).toBe(true);
      expect(r.json.deactivated_at).toBeUndefined();
      const back = await call('/api/me', { token: s.bob, snap: 'me-bob' });
      expect(back.json.authenticated).toBe(true);
      const nf = await call('/api/admin/users/local:nobody-here/deactivate', { token: ADMIN_TOKEN, method: 'POST', snap: 'admin-deactivate-unknown' });
      expect(nf.status).toBe(404);
    });
  });

  describe('self-service account API', () => {
    it('lists own tokens', async () => {
      const r = await call('/api/tokens', { token: s.alice, snap: 'account-list-tokens' });
      expect(r.status).toBe(200);
      expect(r.json.tokens.map((t: TokenItem) => t.hash)).toEqual([s.aliceHash]);
    });

    it('mints and revokes own tokens', async () => {
      const m = await call('/api/tokens', { token: s.alice, json: { name: 'laptop' } });
      expect(m.status).toBe(201);
      norm.add(m.json.token, 'alice-laptop-token');
      norm.add(m.json.hash, 'alice-laptop-hash');
      checkSnap('account-mint-token', snapshot(m));
      expect(m.json.user_id).toBe(`local:${ALICE}`);
      const empty = await call('/api/tokens', { token: s.alice, method: 'POST' });
      expect(empty.status).toBe(201);
      expect(empty.json.name).toBe('account');
      norm.add(empty.json.token, 'alice-empty-token');
      norm.add(empty.json.hash, 'alice-empty-hash');
      const bad = await call('/api/tokens', { token: s.alice, body: '{', headers: { 'content-type': 'application/json' }, snap: 'account-mint-badjson' });
      expect(bad.status).toBe(400);
      const other = await call(`/api/tokens/${s.bobHash}`, { token: s.alice, method: 'DELETE', snap: 'account-revoke-other' });
      expect(other.status).toBe(404);
      expect(other.json).toEqual({ error: 'token not found' });
      const del = await call(`/api/tokens/${m.json.hash}`, { token: s.alice, method: 'DELETE', snap: 'account-revoke' });
      expect(del.status).toBe(204);
      const del2 = await call(`/api/tokens/${empty.json.hash}`, { token: s.alice, method: 'DELETE' });
      expect(del2.status).toBe(204);
    });

    it('updates own display name', async () => {
      const r = await call('/api/me', { token: s.alice, method: 'PATCH', json: { name: '  Alice A  ' }, snap: 'account-patch-me' });
      expect(r.status).toBe(200);
      expect(r.json).toMatchObject({ authenticated: true, username: ALICE, name: 'Alice A' });
      const empty = await call('/api/me', { token: s.alice, method: 'PATCH', json: { name: ' ' }, snap: 'account-patch-me-empty' });
      expect(empty.status).toBe(400);
      expect(empty.json).toEqual({ error: 'name required' });
      const long = await call('/api/me', { token: s.alice, method: 'PATCH', json: { name: 'x'.repeat(121) }, snap: 'account-patch-me-long' });
      expect(long.status).toBe(400);
      expect(long.json).toEqual({ error: 'name too long (max 120)' });
    });
  });

  describe('pastes: create', () => {
    it('JSON text', async () => {
      const content = `# Conformance\n\nHello **world** ${WORD}\n\n![shot](attachment://shot.png)\n`;
      const r = await call('/api/pastes', { token: s.alice, json: { type: 'text', content, filename: 'notes.md', language: 'markdown', visibility: 'public' } });
      expect(r.status).toBe(201);
      reg(r.json.id, 'P_pub');
      checkSnap('create-json-text', snapshot(r));
      expect(r.json).toMatchObject({
        url: `${BASE_URL}/${r.json.id}`, raw_url: `${BASE_URL}/${r.json.id}/raw`, kind: 'text', filename: 'notes.md',
        content_type: 'text/plain; charset=utf-8', size: Buffer.byteLength(content), language: 'markdown', visibility: 'public', owner: ALICE,
      });
      expect(r.json.id).toMatch(/^[A-Za-z0-9]{8}$/);
      expect(r.json.updated_at).toBeUndefined();
      // No expires_in: 90 days (paste#11; the Go server made it permanent).
      expect(Date.parse(r.json.expires_at) - Date.parse(r.json.created_at)).toBe(90 * 24 * 3_600_000);
      s.pubContent = content;
    });

    it('raw text/plain body with query options', async () => {
      const r = await call(`/api/pastes?visibility=unlisted&filename=log.txt&language=text&expires_in=1d`, {
        token: s.alice, body: `plain body ${WORD}\n`, headers: { 'content-type': 'text/plain' },
      });
      expect(r.status).toBe(201);
      reg(r.json.id, 'P_unl');
      checkSnap('create-raw-text', snapshot(r));
      expect(r.json.visibility).toBe('unlisted');
      expect(r.json.content_type).toBe('text/plain; charset=utf-8');
      expect(secs(r.json.expires_at) - secs(r.json.created_at)).toBeGreaterThanOrEqual(86400 - 2);
      expect(secs(r.json.expires_at) - secs(r.json.created_at)).toBeLessThanOrEqual(86400 + 2);
    });

    it('JSON private, default visibility, image base64', async () => {
      const p = await call('/api/pastes', { token: s.alice, json: { content: `secret ${WORD}`, visibility: 'PRIVATE' } });
      expect(p.status).toBe(201);
      reg(p.json.id, 'P_priv');
      expect(p.json.visibility).toBe('private');
      expect(p.json.filename).toBeUndefined();
      const d = await call('/api/pastes', { token: s.alice, json: { content: 'defaults' } });
      reg(d.json.id, 'P_def');
      expect(d.json.visibility).toBe('unlisted');
      const img = await call('/api/pastes', { token: s.alice, json: { type: 'image', content: PNG.toString('base64'), encoding: 'base64', filename: 'pic.png', visibility: 'public' } });
      expect(img.status).toBe(201);
      reg(img.json.id, 'P_img');
      expect(img.json).toMatchObject({ kind: 'image', content_type: 'image/png', size: PNG.length });
      checkSnap('create-json-private', snapshot(p));
      checkSnap('create-json-default', snapshot(d));
      checkSnap('create-json-image', snapshot(img));
    });

    it('JSON validation errors', async () => {
      const b64 = await call('/api/pastes', { token: s.alice, json: { content: '!!!notbase64', encoding: 'base64', type: 'file' }, snap: 'create-bad-base64' });
      expect(b64.status).toBe(400);
      expect(b64.json.error).toMatch(/^base64 decode: /);
      const vis = await call('/api/pastes', { token: s.alice, json: { content: 'x', visibility: 'secret' }, snap: 'create-bad-visibility' });
      expect(vis.status).toBe(400);
      expect(vis.json).toEqual({ error: 'invalid visibility "secret" (want public|unlisted|private)' });
      const exp = await call('/api/pastes', { token: s.alice, json: { content: 'x', expires_in: 'soon' }, snap: 'create-bad-expiry' });
      expect(exp.status).toBe(400);
      expect(exp.json).toEqual({ error: 'invalid expiry; use 1h, 1d, 7d, 30d, or permanent' });
      const js = await call('/api/pastes', { token: s.alice, body: '{"content":', headers: { 'content-type': 'application/json' }, snap: 'create-bad-json' });
      expect(js.status).toBe(400);
      expect(js.json.error).toMatch(/^invalid json: /);
      const ct = await call('/api/pastes', { token: s.alice, body: '<x/>', headers: { 'content-type': 'application/xml' }, snap: 'create-unsupported-type' });
      expect(ct.status).toBe(415);
      expect(ct.json).toEqual({ error: 'unsupported Content-Type' });
      // A form-encoded POST with a bearer token and no Origin header must
      // reach the handler (no CSRF origin rejection) and get Go's 415.
      const form = await call('/api/pastes', { token: s.alice, body: 'content=hello', headers: { 'content-type': 'application/x-www-form-urlencoded' }, snap: 'create-form-urlencoded' });
      expect(form.status).toBe(415);
      expect(form.json).toEqual({ error: 'unsupported Content-Type' });
    });

    it('multipart file / content / neither', async () => {
      const f = await call('/api/pastes', { token: s.alice, body: multipart({ file: { data: PNG, filename: 'shot.png', type: 'image/png' }, visibility: 'public', expires_in: '7d' }) });
      expect(f.status).toBe(201);
      reg(f.json.id, 'P_mpimg');
      expect(f.json).toMatchObject({ kind: 'image', content_type: 'image/png', filename: 'shot.png', visibility: 'public' });
      const c = await call('/api/pastes', { token: s.alice, body: multipart({ content: 'form content', filename: 'f.csv', language: 'csv' }) });
      expect(c.status).toBe(201);
      reg(c.json.id, 'P_mptext');
      expect(c.json).toMatchObject({ kind: 'text', content_type: 'text/csv; charset=utf-8', language: 'csv' });
      const n = await call('/api/pastes', { token: s.alice, body: multipart({ language: 'x' }), snap: 'create-multipart-empty' });
      expect(n.status).toBe(400);
      expect(n.json).toEqual({ error: "expected 'file' part or 'content' field" });
      checkSnap('create-multipart-file', snapshot(f));
      checkSnap('create-multipart-content', snapshot(c));
    });

    it('/api/uploads is broken in Go and must stay so', async () => {
      // GO BUG, preserved: upload() overwrites Content-Type with a bare
      // "multipart/form-data" (dropping the boundary) before parsing, so
      // every /api/uploads request fails with 400.
      const u = await call('/api/uploads', { token: s.alice, body: multipart({ file: { data: '{"a":1}', filename: 'data.json' } }), snap: 'upload-alias' });
      expect(u.status).toBe(400);
      expect(u.json.error).toMatch(/^multipart: /);
    });

    it('multipart kinds from content type', async () => {
      const up = (fields: Parameters<typeof multipart>[0]) => call('/api/pastes', { token: s.alice, body: multipart(fields) });
      const j = await up({ file: { data: '{"a":1}', filename: 'data.json' } });
      expect(j.status).toBe(201);
      reg(j.json.id, 'P_json');
      expect(j.json).toMatchObject({ kind: 'file', content_type: 'application/json' });
      const v = await up({ file: { data: MP4, filename: 'clip.mp4' } });
      reg(v.json.id, 'P_mp4');
      expect(v.json).toMatchObject({ kind: 'video', content_type: 'video/mp4' });
      const sniff = await up({ file: { data: MP4, filename: 'clip.qqq' } });
      reg(sniff.json.id, 'P_sniff');
      expect(sniff.json).toMatchObject({ kind: 'video', content_type: 'video/mp4' });
      const bin = await up({ file: { data: Buffer.from([0, 1, 2, 3, 255]), filename: 'blob.qqq' } });
      reg(bin.json.id, 'P_bin');
      expect(bin.json).toMatchObject({ kind: 'file', content_type: 'application/octet-stream' });
      const partType = await up({ file: { data: 'col\n', filename: 'noext', type: 'text/x-custom' } });
      reg(partType.json.id, 'P_parttype');
      expect(partType.json).toMatchObject({ kind: 'text', content_type: 'text/x-custom' });
      const typed = await up({ type: 'file', file: { data: PNG, filename: 'forced.png', type: 'image/png' } });
      reg(typed.json.id, 'P_forced');
      expect(typed.json).toMatchObject({ kind: 'file', content_type: 'image/png' });
      checkSnap('multipart-json', snapshot(j));
      checkSnap('multipart-mp4', snapshot(v));
      checkSnap('multipart-sniff', snapshot(sniff));
      checkSnap('multipart-bin', snapshot(bin));
      checkSnap('multipart-part-type', snapshot(partType));
      checkSnap('multipart-typed', snapshot(typed));
    });
  });

  describe('pastes: read and visibility', () => {
    it('metadata respects visibility', async () => {
      const anon = await call(`/api/pastes/${s.P_pub}`, { snap: 'meta-anon' });
      expect(anon.status).toBe(401);
      const pub = await call(`/api/pastes/${s.P_pub}`, { token: s.bob, snap: 'meta-public-other' });
      expect(pub.status).toBe(200);
      const unl = await call(`/api/pastes/${s.P_unl}`, { token: s.bob, snap: 'meta-unlisted-other' });
      expect(unl.status).toBe(200);
      const priv = await call(`/api/pastes/${s.P_priv}`, { token: s.bob, snap: 'meta-private-other' });
      expect(priv.status).toBe(404);
      expect(priv.json).toEqual({ error: 'paste not found' });
      const own = await call(`/api/pastes/${s.P_priv}`, { token: s.alice, snap: 'meta-private-owner' });
      expect(own.status).toBe(200);
      const nf = await call('/api/pastes/zzzzzzzz', { token: s.alice, snap: 'meta-unknown' });
      expect(nf.status).toBe(404);
    });

    it('raw routes serve bytes and respect visibility', async () => {
      const pub = await call(`/${s.P_pub}/raw`, { snap: 'raw-public-anon' });
      expect(pub.status).toBe(200);
      expect(pub.text).toBe(s.pubContent);
      expect(pub.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(pub.headers.get('x-content-type-options')).toBe('nosniff');
      expect(pub.headers.get('content-length')).toBe(String(Buffer.byteLength(s.pubContent)));
      expect(pub.headers.get('content-disposition')).toBeNull();
      const unl = await call(`/${s.P_unl}/raw`, { snap: 'raw-unlisted-anon' });
      expect(unl.status).toBe(200);
      const priv = await call(`/${s.P_priv}/raw`, { snap: 'raw-private-anon' });
      expect(priv.status).toBe(404);
      expect(priv.text).toBe('404 page not found\n');
      const privOther = await call(`/${s.P_priv}/raw`, { token: s.bob, snap: 'raw-private-other' });
      expect(privOther.status).toBe(404);
      const own = await call(`/${s.P_priv}/raw`, { token: s.alice, snap: 'raw-private-owner' });
      expect(own.status).toBe(200);
      const dl = await call(`/${s.P_pub}/dl`, { snap: 'dl-public' });
      expect(dl.headers.get('content-disposition')).toBe('attachment; filename=notes.md');
      const dlNoName = await call(`/${s.P_priv}/dl`, { token: s.alice, snap: 'dl-noname' });
      expect(dlNoName.headers.get('content-disposition')).toBe(`attachment; filename=${s.P_priv}`);
      const file = await call(`/${s.P_bin}/raw`, { snap: 'raw-file-inline' });
      expect(file.headers.get('content-disposition')).toBe('inline');
      const img = await call(`/${s.P_img}/raw`, { snap: 'raw-image' });
      expect(img.bytes.equals(PNG)).toBe(true);
      expect(img.headers.get('content-type')).toBe('image/png');
      const nf = await call('/zzzzzzzz/raw', { snap: 'raw-unknown' });
      expect(nf.status).toBe(404);
    });

    it('lists own pastes with filters', async () => {
      const own = await call('/api/pastes', { token: s.alice, snap: 'list-own', shape: sortPastes });
      expect(own.status).toBe(200);
      const ids = own.json.pastes.map((p: PasteItem) => p.id);
      for (const label of ['P_pub', 'P_unl', 'P_priv', 'P_img']) expect(ids).toContain(s[label]);
      const created = own.json.pastes.map((p: PasteItem) => secs(p.created_at));
      expect([...created].sort((a, b) => b - a)).toEqual(created);
      const priv = await call('/api/pastes?visibility=private', { token: s.alice, snap: 'list-own-private', shape: sortPastes });
      expect(priv.json.pastes.map((p: PasteItem) => p.id)).toEqual([s.P_priv]);
      const bad = await call('/api/pastes?visibility=nope', { token: s.alice, snap: 'list-bad-visibility' });
      expect(bad.status).toBe(400);
      const lim = await call('/api/pastes?limit=2&offset=1', { token: s.alice });
      expect(lim.json.pastes).toHaveLength(2);
      expect(lim.json.pastes[0].id).toBe(own.json.pastes[1].id);
      const bob = await call('/api/pastes', { token: s.bob, snap: 'list-bob-empty' });
      expect(bob.json).toEqual({ pastes: [] });
    });

    it('lists public and all scopes', async () => {
      const pub = await call('/api/pastes?scope=public', { token: s.bob, snap: 'list-scope-public', shape: onlyKnown(known) });
      const ids = pub.json.pastes.map((p: PasteItem) => p.id);
      expect(ids).toContain(s.P_pub);
      expect(ids).not.toContain(s.P_unl);
      expect(ids).not.toContain(s.P_priv);
      const all = await call('/api/pastes?scope=all&limit=200', { token: s.bob, snap: 'list-scope-all', shape: onlyKnown(known) });
      const allIds = all.json.pastes.map((p: PasteItem) => p.id);
      expect(allIds).toContain(s.P_priv);
    });

    it('search is owner-only filename/ID metadata (no body search)', async () => {
      const byName = await call('/api/search?q=notes', { token: s.alice, shape: sortPastes });
      expect(byName.status).toBe(200);
      expect(byName.json.query).toBe('notes');
      expect(byName.json.pastes.map((p: PasteItem) => p.id)).toEqual([s.P_pub]);
      const byBody = await call(`/api/search?q=${WORD}`, { token: s.alice });
      expect(byBody.json.pastes).toEqual([]);
      const other = await call('/api/search?q=notes', { token: s.bob });
      expect(other.json.pastes).toEqual([]);
      const e = await call('/api/search?q=%20', { token: s.alice, snap: 'search-empty' });
      expect(e.json).toEqual({ query: '', pastes: [] });
    });
  });

  describe('slugs', () => {
    it('probe, reserve, collide', async () => {
      const free = await call(`/api/slug/${SLUG}`, { token: s.alice, method: 'HEAD', snap: 'slug-free' });
      expect(free.status).toBe(200);
      const c = await call('/api/pastes', { token: s.alice, json: { content: 'slugged', slug: SLUG, visibility: 'public' }, snap: 'slug-create' });
      expect(c.status).toBe(201);
      expect(c.json.id).toBe(SLUG);
      known.add(SLUG);
      const taken = await call(`/api/slug/${SLUG}`, { token: s.alice, method: 'HEAD', snap: 'slug-taken-head' });
      expect(taken.status).toBe(409);
      const takenGet = await call(`/api/slug/${SLUG}`, { token: s.alice, snap: 'slug-taken-get' });
      expect(takenGet.status).toBe(409);
      expect(takenGet.text).toBe('');
      const short = await call('/api/slug/ab', { token: s.alice, method: 'HEAD', snap: 'slug-short' });
      expect(short.status).toBe(400);
      // Go writes the UTF-8 bytes of the en dash straight into the header;
      // fetch exposes header bytes as latin1.
      expect(Buffer.from(short.headers.get('x-slug-reason') ?? '', 'latin1').toString('utf8')).toBe('slug must be 3–40 characters');
      const reserved = await call('/api/slug/api', { token: s.alice, method: 'HEAD', snap: 'slug-reserved' });
      expect(reserved.status).toBe(400);
      expect(reserved.headers.get('x-slug-reason')).toBe('slug "api" is reserved');
      const digits = await call('/api/slug/12345', { token: s.alice, snap: 'slug-digits' });
      expect(digits.status).toBe(400);
      const dup = await call('/api/pastes', { token: s.alice, json: { content: 'again', slug: SLUG }, snap: 'slug-create-dup' });
      expect(dup.status).toBe(409);
      expect(dup.json).toEqual({ error: 'storage: id already taken' });
      const bad = await call('/api/pastes', { token: s.alice, json: { content: 'x', slug: 'Bad_Slug' }, snap: 'slug-create-invalid' });
      expect(bad.status).toBe(400);
      const rawSlug = await call(`/${SLUG}/raw`, { snap: 'slug-raw' });
      expect(rawSlug.text).toBe('slugged');
    });
  });

  describe('pastes: update', () => {
    it('owner updates content, filename, visibility, expiry', async () => {
      const r = await call(`/api/pastes/${s.P_unl}`, { token: s.alice, method: 'PATCH', json: { content: `new longer body ${WORD}`, filename: 'renamed.txt' }, snap: 'update-content' });
      expect(r.status).toBe(200);
      expect(r.json).toMatchObject({ filename: 'renamed.txt', size: `new longer body ${WORD}`.length, content_type: 'text/plain; charset=utf-8' });
      expect(typeof r.json.updated_at).toBe('string');
      const raw = await call(`/${s.P_unl}/raw`);
      expect(raw.text).toBe(`new longer body ${WORD}`);
      const v = await call(`/api/pastes/${s.P_unl}`, { token: s.alice, method: 'PATCH', json: { visibility: 'private', expires_in: '1h' }, snap: 'update-visibility-expiry' });
      expect(v.json.visibility).toBe('private');
      const delta = secs(v.json.expires_at) - Date.now() / 1000;
      expect(delta).toBeGreaterThan(3600 - 5);
      expect(delta).toBeLessThan(3600 + 5);
      const perm = await call(`/api/pastes/${s.P_unl}`, { token: s.alice, method: 'PATCH', json: { expires_in: 'permanent', visibility: 'unlisted' }, snap: 'update-permanent' });
      expect(perm.json.expires_at).toBeUndefined();
      const lang = await call(`/api/pastes/${s.P_unl}`, { token: s.alice, method: 'PATCH', json: { language: '' }, snap: 'update-clear-language' });
      expect(lang.json.language).toBeUndefined();
    });

    it('update errors', async () => {
      const vis = await call(`/api/pastes/${s.P_unl}`, { token: s.alice, method: 'PATCH', json: { visibility: 'x' }, snap: 'update-bad-visibility' });
      expect(vis.status).toBe(400);
      const exp = await call(`/api/pastes/${s.P_unl}`, { token: s.alice, method: 'PATCH', json: { expires_in: 'x' }, snap: 'update-bad-expiry' });
      expect(exp.status).toBe(400);
      const js = await call(`/api/pastes/${s.P_unl}`, { token: s.alice, method: 'PATCH', body: 'nope', headers: { 'content-type': 'application/json' }, snap: 'update-bad-json' });
      expect(js.status).toBe(400);
      const other = await call(`/api/pastes/${s.P_pub}`, { token: s.bob, method: 'PATCH', json: { filename: 'x' }, snap: 'update-not-owner' });
      expect(other.status).toBe(403);
      expect(other.json).toEqual({ error: 'not your paste' });
      const nf = await call('/api/pastes/zzzzzzzz', { token: s.alice, method: 'PATCH', json: {}, snap: 'update-unknown' });
      expect(nf.status).toBe(404);
    });
  });

  describe('markdown rendering', () => {
    it('rendered and preview', async () => {
      const r = await call(`/api/pastes/${s.P_pub}/rendered`, { snap: 'rendered-public-anon' });
      expect(r.status).toBe(200);
      expect(typeof r.json.html).toBe('string');
      expect(r.json.html).toContain('<strong>world</strong>');
      const txt = await call(`/api/pastes/${s.P_unl}/rendered`, { snap: 'rendered-not-markdown' });
      expect(txt.status).toBe(400);
      expect(txt.json).toEqual({ error: 'not a markdown paste' });
      const pv = await call('/api/preview', { token: s.alice, json: { content: '# Hi\n\n*x* <script>alert(1)</script>' }, snap: 'preview' });
      expect(pv.status).toBe(200);
      expect(pv.json.html).not.toContain('<script>');
      const nf = await call('/api/pastes/zzzzzzzz/rendered', { snap: 'rendered-unknown' });
      expect(nf.status).toBe(404);
    });
  });

  describe('attachments', () => {
    it('add', async () => {
      const a = await call(`/api/pastes/${s.P_pub}/files`, { token: s.alice, body: multipart({ file: { data: PNG, filename: 'shot.png', type: 'image/png' } }), snap: 'attach-add' });
      expect(a.status).toBe(201);
      expect(a.json).toMatchObject({ name: 'shot.png', url: `${BASE_URL}/${s.P_pub}/files/shot.png`, content_type: 'image/png', size: PNG.length, sha256: sha256(PNG) });
      const n = await call(`/api/pastes/${s.P_pub}/files`, { token: s.alice, body: multipart({ name: 'second.txt', file: { data: 'hello', filename: 'ignored.bin', type: 'text/plain' } }), snap: 'attach-add-named' });
      expect(n.status).toBe(201);
      expect(n.json.name).toBe('second.txt');
      const over = await call(`/api/pastes/${s.P_pub}/files`, { token: s.alice, body: multipart({ file: { data: 'v2', filename: 'second.txt', type: 'text/plain' } }), snap: 'attach-overwrite' });
      expect(over.status).toBe(201);
      expect(over.json.sha256).toBe(sha256('v2'));
    });

    it('add errors', async () => {
      const bad = await call(`/api/pastes/${s.P_pub}/files`, { token: s.alice, body: multipart({ file: { data: 'x', filename: 'Bad Name.png' } }), snap: 'attach-bad-name' });
      expect(bad.status).toBe(400);
      expect(bad.json).toEqual({ error: 'attachment name must match [a-z0-9][a-z0-9._-]*' });
      const dots = await call(`/api/pastes/${s.P_pub}/files`, { token: s.alice, body: multipart({ name: 'a..b', file: { data: 'x', filename: 'x' } }), snap: 'attach-dotdot' });
      expect(dots.status).toBe(400);
      const nofile = await call(`/api/pastes/${s.P_pub}/files`, { token: s.alice, body: multipart({ name: 'x.txt' }), snap: 'attach-no-file' });
      expect(nofile.status).toBe(400);
      expect(nofile.json).toEqual({ error: 'file part missing' });
      const json = await call(`/api/pastes/${s.P_pub}/files`, { token: s.alice, json: { name: 'x' }, snap: 'attach-not-multipart' });
      expect(json.status).toBe(400);
      expect(json.json.error).toMatch(/^expected multipart\/form-data: /);
      const other = await call(`/api/pastes/${s.P_pub}/files`, { token: s.bob, body: multipart({ file: { data: 'x', filename: 'x.txt' } }), snap: 'attach-not-owner' });
      expect(other.status).toBe(403);
      const nf = await call('/api/pastes/zzzzzzzz/files', { token: s.alice, body: multipart({ file: { data: 'x', filename: 'x.txt' } }), snap: 'attach-unknown-paste' });
      expect(nf.status).toBe(404);
    });

    it('list and serve', async () => {
      const l = await call(`/api/pastes/${s.P_pub}/files`, { token: s.bob, snap: 'attach-list', shape: (j) => ({ attachments: [...j.attachments].sort(byId) }) });
      expect(l.status).toBe(200);
      expect(l.json.attachments.map((a: AttachmentItem) => a.name).sort()).toEqual(['second.txt', 'shot.png']);
      const f = await call(`/${s.P_pub}/files/shot.png`, { snap: 'attach-serve' });
      expect(f.status).toBe(200);
      expect(f.bytes.equals(PNG)).toBe(true);
      expect(f.headers.get('etag')).toBe(`"${sha256(PNG)}"`);
      expect(f.headers.get('cache-control')).toBe('private, max-age=3600');
      expect(f.headers.get('x-content-type-options')).toBe('nosniff');
      expect(f.headers.get('content-disposition')).toBeNull();
      const raw = await call(`/${s.P_pub}/files/shot.png/raw`, { snap: 'attach-serve-raw' });
      expect(raw.status).toBe(200);
      const dl = await call(`/${s.P_pub}/files/shot.png/dl`, { snap: 'attach-serve-dl' });
      expect(dl.headers.get('content-disposition')).toBe('attachment; filename=shot.png');
      const nf = await call(`/${s.P_pub}/files/nope.png`, { snap: 'attach-serve-unknown' });
      expect(nf.status).toBe(404);
      const rendered = await call(`/api/pastes/${s.P_pub}/rendered`, { snap: 'rendered-with-attachment' });
      expect(rendered.json.html).toContain(`/${s.P_pub}/files/shot.png`);
    });

    it('private paste attachments are private', async () => {
      const a = await call(`/api/pastes/${s.P_priv}/files`, { token: s.alice, body: multipart({ file: { data: 'private bytes', filename: 'p.txt', type: 'text/plain' } }) });
      expect(a.status).toBe(201);
      const anon = await call(`/${s.P_priv}/files/p.txt`, { snap: 'attach-private-anon' });
      expect(anon.status).toBe(404);
      const list = await call(`/api/pastes/${s.P_priv}/files`, { token: s.bob, snap: 'attach-private-list-other' });
      expect(list.status).toBe(404);
      expect(list.json).toEqual({ error: 'not found' });
      const own = await call(`/${s.P_priv}/files/p.txt`, { token: s.alice, snap: 'attach-private-owner' });
      expect(own.status).toBe(200);
    });

    it('delete', async () => {
      const other = await call(`/api/pastes/${s.P_pub}/files/second.txt`, { token: s.bob, method: 'DELETE', snap: 'attach-delete-not-owner' });
      expect(other.status).toBe(403);
      const d = await call(`/api/pastes/${s.P_pub}/files/second.txt`, { token: s.alice, method: 'DELETE', snap: 'attach-delete' });
      expect(d.status).toBe(204);
      const again = await call(`/api/pastes/${s.P_pub}/files/second.txt`, { token: s.alice, method: 'DELETE', snap: 'attach-delete-again' });
      expect(again.status).toBe(404);
      expect(again.json).toEqual({ error: 'attachment not found' });
    });
  });

  describe('expiry', () => {
    it('expired pastes vanish but stay deletable', async () => {
      const c = await call('/api/pastes', { token: s.alice, json: { content: 'short lived', expires_in: '1s', visibility: 'public' } });
      expect(c.status).toBe(201);
      reg(c.json.id, 'P_exp');
      await new Promise((r) => setTimeout(r, 2500));
      const meta = await call(`/api/pastes/${s.P_exp}`, { token: s.alice, snap: 'expired-meta' });
      expect(meta.status).toBe(404);
      const raw = await call(`/${s.P_exp}/raw`, { snap: 'expired-raw' });
      expect(raw.status).toBe(404);
      const list = await call('/api/pastes?limit=200', { token: s.alice });
      expect(list.json.pastes.map((p: PasteItem) => p.id)).not.toContain(s.P_exp);
      const patch = await call(`/api/pastes/${s.P_exp}`, { token: s.alice, method: 'PATCH', json: { filename: 'x' }, snap: 'expired-patch' });
      expect(patch.status).toBe(410);
      expect(patch.json).toEqual({ error: 'paste expired' });
      const del = await call(`/api/pastes/${s.P_exp}`, { token: s.alice, method: 'DELETE', snap: 'expired-delete' });
      expect(del.status).toBe(204);
    });
  });

  describe('pastes: delete', () => {
    it('owner-only delete', async () => {
      const other = await call(`/api/pastes/${s.P_img}`, { token: s.bob, method: 'DELETE', snap: 'delete-not-owner' });
      expect(other.status).toBe(403);
      const d = await call(`/api/pastes/${s.P_img}`, { token: s.alice, method: 'DELETE', snap: 'delete' });
      expect(d.status).toBe(204);
      expect(d.text).toBe('');
      const again = await call(`/api/pastes/${s.P_img}`, { token: s.alice, method: 'DELETE', snap: 'delete-again' });
      expect(again.status).toBe(404);
      const raw = await call(`/${s.P_img}/raw`, { snap: 'delete-raw' });
      expect(raw.status).toBe(404);
    });
  });

  describe('MCP', () => {
    it('initialize, ping, notifications, batches', async () => {
      const init = await mcp(s.alice, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'conformance', version: '1' } } }, 'mcp-initialize');
      expect(init.status).toBe(200);
      expect(init.json).toMatchObject({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'paste', version: '0.1.0' }, capabilities: { tools: {} } } });
      const ping = await mcp(s.alice, { jsonrpc: '2.0', id: 'p1', method: 'ping' }, 'mcp-ping');
      expect(ping.json).toEqual({ jsonrpc: '2.0', id: 'p1', result: {} });
      const note = await mcp(s.alice, { jsonrpc: '2.0', method: 'notifications/initialized' }, 'mcp-notification');
      expect(note.status).toBe(202);
      expect(note.text).toBe('');
      const unknownNote = await mcp(s.alice, { jsonrpc: '2.0', method: 'notifications/whatever' }, 'mcp-notification-unknown');
      expect(unknownNote.status).toBe(202);
      const batch = await mcp(s.alice, [{ jsonrpc: '2.0', id: 7, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }], 'mcp-batch');
      expect(batch.json).toEqual([{ jsonrpc: '2.0', id: 7, result: {} }]);
      const allNotes = await mcp(s.alice, [{ jsonrpc: '2.0', method: 'notifications/initialized' }], 'mcp-batch-notifications');
      expect(allNotes.status).toBe(202);
      const nullId = await mcp(s.alice, { jsonrpc: '2.0', id: null, method: 'ping' }, 'mcp-null-id');
      expect(nullId.status).toBe(202);
    });

    it('protocol errors', async () => {
      const unk = await mcp(s.alice, { jsonrpc: '2.0', id: 2, method: 'resources/list' }, 'mcp-method-not-found');
      expect(unk.json).toEqual({ jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'method not found: resources/list' } });
      const parse = await mcp(s.alice, '{"jsonrpc":', 'mcp-parse-error');
      expect(parse.status).toBe(200);
      expect(parse.json.error.code).toBe(-32700);
      expect(parse.json.id).toBeUndefined();
      const empty = await mcp(s.alice, '  ', 'mcp-empty-body');
      expect(empty.json).toEqual({ jsonrpc: '2.0', error: { code: -32700, message: 'empty body' } });
      const badParams = await mcp(s.alice, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: 5 }, 'mcp-invalid-params');
      expect(badParams.json.error.code).toBe(-32000);
      expect(badParams.json.error.message).toMatch(/^invalid params: /);
      const get = await call('/mcp', { token: s.alice, snap: 'mcp-get' });
      expect(get.status).toBe(405);
      expect(get.headers.get('allow')).toBe('POST');
      expect(get.text).toBe('GET not supported on /mcp; use POST with JSON-RPC\n');
    });

    it('tools/list', async () => {
      const r = await mcp(s.alice, { jsonrpc: '2.0', id: 4, method: 'tools/list' }, 'mcp-tools-list');
      expect(r.json.result.tools.map((t: ToolItem) => t.name)).toEqual([
        'upload_text', 'upload_image', 'upload_video', 'upload_file', 'get_paste', 'list_pastes',
        'delete_paste', 'update_paste', 'add_attachment', 'list_attachments', 'delete_attachment',
        'convert', 'convert_status', 'convert_cancel',
      ]);
    });

    it('upload_text', async () => {
      const r = await tool(s.alice, 'upload_text', { content: `# mcp ${WORD}\n`, filename: 'm.md', language: 'markdown', visibility: 'public', slug: MCP_SLUG, expires_in: '7d' }, 'mcp-upload-text');
      const sc = r.result.structuredContent;
      expect(sc).toMatchObject({ id: MCP_SLUG, url: `${BASE_URL}/${MCP_SLUG}`, raw_url: `${BASE_URL}/${MCP_SLUG}/raw`, kind: 'text', visibility: 'public', filename: 'm.md', language: 'markdown', owner: ALICE, content_type: 'text/plain; charset=utf-8' });
      expect(r.result.content).toEqual([{ type: 'text', text: `${BASE_URL}/${MCP_SLUG}` }]);
      expect(r.result.isError).toBeUndefined();
      known.add(MCP_SLUG);
      const txt = await tool(s.alice, 'upload_text', { content: 'plain', filename: 'a.txt' }, 'mcp-upload-text-default', { before: (r) => reg(r.json.result.structuredContent.id, 'M_txt') });
      expect(txt.result.structuredContent.visibility).toBe('unlisted');
      expect(txt.result.structuredContent.content_type).toBe('text/plain; charset=utf-8');
      const priv = await tool(s.alice, 'upload_text', { content: 'mcp private', visibility: 'private' }, 'mcp-upload-text-private', { before: (r) => reg(r.json.result.structuredContent.id, 'M_priv') });
    });

    it('upload_text errors', async () => {
      const cases: [string, unknown, string][] = [
        ['mcp-upload-text-missing', {}, 'content is required'],
        ['mcp-upload-text-bad-visibility', { content: 'x', visibility: 'nope' }, 'invalid visibility "nope" (want public|unlisted|private)'],
        ['mcp-upload-text-dup-slug', { content: 'x', slug: MCP_SLUG }, 'storage: id already taken'],
        ['mcp-upload-text-bad-slug', { content: 'x', slug: 'api' }, 'slug "api" is reserved'],
        ['mcp-upload-text-bad-expiry', { content: 'x', expires_in: 'forever' }, 'invalid expiry; use 1h, 1d, 7d, 30d, or permanent'],
      ];
      for (const [snap, args, msg] of cases) {
        const r = await tool(s.alice, 'upload_text', args, snap);
        expect(r.result, snap).toEqual({ content: [{ type: 'text', text: msg }], isError: true });
      }
      const badArgs = await tool(s.alice, 'upload_text', 'not-an-object', 'mcp-upload-text-bad-args');
      expect(badArgs.result.isError).toBe(true);
      expect(badArgs.result.content[0].text).toMatch(/^invalid arguments: /);
    });

    it('upload_image / upload_video / upload_file', async () => {
      const img = await tool(s.alice, 'upload_image', { content: PNG.toString('base64'), filename: 'i.png', visibility: 'public' }, 'mcp-upload-image', { before: (r) => reg(r.json.result.structuredContent.id, 'M_img') });
      expect(img.result.structuredContent).toMatchObject({ kind: 'image', content_type: 'image/png', size: PNG.length });
      const urlsafe = await tool(s.alice, 'upload_image', { content: PNG.toString('base64url') }, 'mcp-upload-image-urlsafe', { before: (r) => reg(r.json.result.structuredContent.id, 'M_img2') });
      expect(urlsafe.result.structuredContent).toMatchObject({ kind: 'image', content_type: 'image/png' });
      const notImg = await tool(s.alice, 'upload_image', { content: Buffer.from('just text').toString('base64') }, 'mcp-upload-image-downgrade', { before: (r) => reg(r.json.result.structuredContent.id, 'M_notimg') });
      expect(notImg.result.structuredContent).toMatchObject({ kind: 'file', content_type: 'text/plain; charset=utf-8' });
      const vid = await tool(s.alice, 'upload_video', { content: MP4.toString('base64'), filename: 'clip.mp4' }, 'mcp-upload-video', { before: (r) => reg(r.json.result.structuredContent.id, 'M_vid') });
      expect(vid.result.structuredContent).toMatchObject({ kind: 'video', content_type: 'video/mp4' });
      const vidSniff = await tool(s.alice, 'upload_video', { content: MP4.toString('base64') }, 'mcp-upload-video-sniff', { before: (r) => reg(r.json.result.structuredContent.id, 'M_vid2') });
      expect(vidSniff.result.structuredContent.content_type).toBe('video/mp4');
      const notVid = await tool(s.alice, 'upload_video', { content: PNG.toString('base64'), content_type: 'image/png' }, 'mcp-upload-video-downgrade', { before: (r) => reg(r.json.result.structuredContent.id, 'M_notvid') });
      expect(notVid.result.structuredContent.kind).toBe('file');
      const pdf = await tool(s.alice, 'upload_file', { content: Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64'), filename: 'report.pdf' }, 'mcp-upload-file', { before: (r) => reg(r.json.result.structuredContent.id, 'M_pdf') });
      expect(pdf.result.structuredContent).toMatchObject({ kind: 'file', content_type: 'application/pdf', filename: 'report.pdf' });
      const noName = await tool(s.alice, 'upload_file', { content: 'eA==' }, 'mcp-upload-file-no-filename');
      expect(noName.result).toEqual({ content: [{ type: 'text', text: 'filename is required for upload_file' }], isError: true });
      const noContent = await tool(s.alice, 'upload_image', {}, 'mcp-upload-image-missing');
      expect(noContent.result.content[0].text).toBe('content is required (base64)');
      const bad64 = await tool(s.alice, 'upload_image', { content: '!!!' }, 'mcp-upload-image-bad-base64');
      expect(bad64.result.isError).toBe(true);
      expect(bad64.result.content[0].text).toMatch(/^decode content: /);
    });

    it('get_paste', async () => {
      const r = await tool(s.alice, 'get_paste', { id: MCP_SLUG }, 'mcp-get-paste');
      expect(r.result.structuredContent.content).toBe(`# mcp ${WORD}\n`);
      expect(r.result.content[0].text).toBe(`Paste ${MCP_SLUG} — text, ${`# mcp ${WORD}\n`.length} bytes\n${BASE_URL}/${MCP_SLUG}`);
      const bin = await tool(s.alice, 'get_paste', { id: s.M_img }, 'mcp-get-paste-binary');
      expect(bin.result.structuredContent.content).toBeUndefined();
      const other = await tool(s.bob, 'get_paste', { id: s.M_priv }, 'mcp-get-paste-private-other');
      expect(other.result).toEqual({ content: [{ type: 'text', text: 'paste not found' }], isError: true });
      const missing = await tool(s.alice, 'get_paste', {}, 'mcp-get-paste-missing-id');
      expect(missing.result.content[0].text).toBe('id is required');
      const nf = await tool(s.alice, 'get_paste', { id: 'zzzzzzzz' }, 'mcp-get-paste-unknown');
      expect(nf.result.content[0].text).toBe('paste not found');
    });

    it('list_pastes', async () => {
      const sortLines = (j: McpPasteListResp) => {
        const r = j.result;
        return {
          ...j,
          result: {
            ...r,
            content: r.content.map((c: McpContentItem) => ({ ...c, text: String(c.text).split('\n').map((l: string) => norm.str(l)).sort().join('\n') })),
            structuredContent: { pastes: [...r.structuredContent.pastes].sort(byId) },
          },
        };
      };
      const r = await tool(s.bob, 'list_pastes', {}, 'mcp-list-pastes-empty');
      expect(r.result).toEqual({ content: [{ type: 'text', text: '(no pastes)' }], structuredContent: { pastes: [] } });
      const a = await tool(s.alice, 'list_pastes', { limit: 200 }, 'mcp-list-pastes', { shape: sortLines });
      const ids = a.result.structuredContent.pastes.map((p: PasteItem) => p.id);
      expect(ids).toContain(MCP_SLUG);
      expect(ids).toContain(s.P_pub);
      const lim = await tool(s.alice, 'list_pastes', { limit: 2 });
      expect(lim.result.structuredContent.pastes).toHaveLength(2);
    });

    it('attachments tools', async () => {
      const add = await tool(s.alice, 'add_attachment', { paste_id: MCP_SLUG, name: 'a.png', content: PNG.toString('base64') }, 'mcp-add-attachment');
      expect(add.result.structuredContent).toMatchObject({ paste_id: MCP_SLUG, name: 'a.png', url: `${BASE_URL}/${MCP_SLUG}/files/a.png`, size: PNG.length, content_type: 'image/png', sha256: sha256(PNG), markdown_ref: '![](attachment://a.png)' });
      const sniff = await tool(s.alice, 'add_attachment', { paste_id: MCP_SLUG, name: 'noext', content: PNG.toString('base64') }, 'mcp-add-attachment-sniff');
      expect(sniff.result.structuredContent.content_type).toBe('image/png');
      const errs: [string, unknown, string][] = [
        ['mcp-add-attachment-bad-name', { paste_id: MCP_SLUG, name: 'A B', content: 'eA==' }, 'attachment name must match [a-z0-9][a-z0-9._-]*'],
        ['mcp-add-attachment-no-paste', { name: 'x', content: 'eA==' }, 'paste_id is required'],
        ['mcp-add-attachment-no-name', { paste_id: MCP_SLUG, content: 'eA==' }, 'name is required'],
        ['mcp-add-attachment-no-content', { paste_id: MCP_SLUG, name: 'x' }, 'content is required (base64)'],
        ['mcp-add-attachment-unknown', { paste_id: 'zzzzzzzz', name: 'x', content: 'eA==' }, 'paste not found'],
      ];
      for (const [snap, args, msg] of errs) {
        const r = await tool(s.alice, 'add_attachment', args, snap);
        expect(r.result, snap).toEqual({ content: [{ type: 'text', text: msg }], isError: true });
      }
      const forb = await tool(s.bob, 'add_attachment', { paste_id: MCP_SLUG, name: 'x', content: 'eA==' }, 'mcp-add-attachment-forbidden');
      expect(forb.result.content[0].text).toBe('forbidden: not your paste');
      const list = await tool(s.bob, 'list_attachments', { paste_id: MCP_SLUG }, 'mcp-list-attachments', {
        shape: (j) => ({ ...j, result: { ...j.result, content: j.result.content.map((c: McpContentItem) => ({ ...c, text: String(c.text).split('\n').map((l: string) => norm.str(l)).sort().join('\n') })), structuredContent: { attachments: [...j.result.structuredContent.attachments].sort(byId) } } }),
      });
      expect(list.result.structuredContent.attachments.map((a: AttachmentItem) => a.name).sort()).toEqual(['a.png', 'noext']);
      const emptyList = await tool(s.alice, 'list_attachments', { paste_id: s.M_txt }, 'mcp-list-attachments-empty');
      expect(emptyList.result.content[0].text).toBe('(no attachments)');
      const privList = await tool(s.bob, 'list_attachments', { paste_id: s.M_priv }, 'mcp-list-attachments-private');
      expect(privList.result.content[0].text).toBe('paste not found');
      const del = await tool(s.alice, 'delete_attachment', { paste_id: MCP_SLUG, name: 'noext' }, 'mcp-delete-attachment');
      expect(del.result).toEqual({ content: [{ type: 'text', text: `deleted ${MCP_SLUG}/noext` }] });
      const again = await tool(s.alice, 'delete_attachment', { paste_id: MCP_SLUG, name: 'noext' }, 'mcp-delete-attachment-again');
      expect(again.result.content[0].text).toBe('attachment not found');
      const forbDel = await tool(s.bob, 'delete_attachment', { paste_id: MCP_SLUG, name: 'a.png' }, 'mcp-delete-attachment-forbidden');
      expect(forbDel.result.content[0].text).toBe('forbidden: not your paste');
      const missing = await tool(s.alice, 'delete_attachment', { paste_id: MCP_SLUG }, 'mcp-delete-attachment-missing');
      expect(missing.result.content[0].text).toBe('paste_id and name are required');
      const served = await call(`/${MCP_SLUG}/files/a.png`);
      expect(served.bytes.equals(PNG)).toBe(true);
    });

    it('delete_paste and unknown tool', async () => {
      const forb = await tool(s.bob, 'delete_paste', { id: s.M_txt }, 'mcp-delete-paste-forbidden');
      expect(forb.result).toEqual({ content: [{ type: 'text', text: 'forbidden: not your paste' }], isError: true });
      const d = await tool(s.alice, 'delete_paste', { id: s.M_txt }, 'mcp-delete-paste');
      expect(d.result).toEqual({ content: [{ type: 'text', text: `deleted ${s.M_txt}` }] });
      const again = await tool(s.alice, 'delete_paste', { id: s.M_txt }, 'mcp-delete-paste-again');
      expect(again.result.content[0].text).toBe('paste not found');
      const noId = await tool(s.alice, 'delete_paste', {}, 'mcp-delete-paste-missing');
      expect(noId.result.content[0].text).toBe('id is required');
      const unk = await tool(s.alice, 'no_such_tool', {}, 'mcp-unknown-tool');
      expect(unk.result).toEqual({ content: [{ type: 'text', text: 'unknown tool: no_such_tool' }], isError: true });
    });
  });
});
