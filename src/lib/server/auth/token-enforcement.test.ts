import Database from 'better-sqlite3';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { callPipeline, newTestApp, multipartBody, type ReqInit } from '../../../../test/helpers';
import { Store, DB_FILENAME, type PasteInput } from '../storage';
import { tempDir } from '../storage/testutil';
import { tokenPolicyDown } from '../storage/token-migration';
import { newToken } from '../id';
import { createAPIToken, hashToken } from './token';
import { tokenExpiryDays } from './token-policy';
import { ROUTES } from '../gate';
import { toolDescriptors } from '../mcp/descriptors';

function seedPaste(store: Store, p: PasteInput, body: string) {
  const blob = store.putBlob(p.id, body);
  store.createPaste({ ...p, size: blob.size, blobRef: blob.ref });
}

// Complete inventory of content, account, provisioning and browser mutations.
const mutations = [
  ['POST', '/moderate/live-pages'],
  ['POST', '/api/pastes'], ['POST', '/api/uploads'],
  ['PATCH', '/api/pastes/owned001'], ['DELETE', '/api/pastes/owned001'],
  ['POST', '/api/pastes/owned001/files'], ['DELETE', '/api/pastes/owned001/files/a.txt'],
  ['POST', '/api/pastes/owned001/convert'], ['DELETE', '/api/convert/jobs/job00001'],
  ['POST', '/api/tokens'], ['DELETE', '/api/tokens/unknown'], ['PATCH', '/api/me'],
  ['POST', '/api/admin/users'], ['POST', '/api/admin/users/local:alice/tokens'],
  ['DELETE', '/api/admin/users/local:alice/tokens/unknown'],
  ['POST', '/api/admin/users/local:bob/deactivate'], ['POST', '/api/admin/users/local:bob/reactivate'],
  ['POST', '/owned001/edit'], ['POST', '/owned001/delete'],
  ['POST', '/account'], ['POST', '/account/profile'], ['POST', '/account/tokens'], ['POST', '/account/tokens/unknown/delete'],
] as const;
const objectMutations = mutations.filter(([, p]) => p.startsWith('/api/pastes/'));
const writeTools = ['upload_text', 'upload_image', 'upload_video', 'upload_file', 'delete_paste', 'update_paste', 'add_attachment', 'delete_attachment', 'convert', 'convert_cancel'];
const readTools = ['get_paste', 'list_pastes', 'list_attachments', 'convert_status'];

function rig(oauth = true) {
  const dir = tempDir();
  const raw = { legacy: newToken(), full: newToken(), read: newToken(), expired: newToken(), write: newToken(), empty: newToken() };
  // Seed an actual old-format token row, then let startup migrate it.
  const before = Store.open(dir);
  before.upsertUser({ id: 'local:alice', username: 'alice', isAdmin: true });
  before.upsertUser({ id: 'local:bob', username: 'bob' });
  before.close();
  const db = new Database(path.join(dir, DB_FILENAME));
  tokenPolicyDown(db);
  db.prepare('INSERT INTO api_tokens(hash,user_id,name,created_at) VALUES (?,?,?,?)').run(hashToken(raw.legacy), 'local:alice', 'legacy', Math.floor(Date.now() / 1000));
  db.close();
  const a = newTestApp({ dataDir: dir, gitlabClientId: oauth ? 'synthetic' : '', gitlabClientSecret: oauth ? 'synthetic' : '', tokenExpiryDays: 7 });
  for (const kind of ['full', 'read', 'write', 'empty', 'expired'] as const) {
    createAPIToken(a.store, 'local:alice', kind, raw[kind], {
      expiresAt: kind === 'expired' ? new Date(Math.floor(Date.now() / 1000) * 1000) : null,
      scopes: kind === 'read' ? ['read'] : kind === 'write' ? ['write'] : kind === 'empty' ? [] : ['read', 'write'],
    });
  }
  seedPaste(a.store, { id: 'owned001', kind: 'text', ownerId: 'local:alice', visibility: 'private' }, 'original');
  seedPaste(a.store, { id: 'hidden01', kind: 'text', ownerId: 'local:bob', visibility: 'private' }, 'hidden');
  // A queued conversion job of alice's (paste#37), for the job routes and tools.
  const now = new Date();
  a.store.putConversion({ id: 'job00001', pasteId: 'owned001', name: '', blobRef: a.store.getPaste('owned001').blobRef, target: 'png', sourceFormat: 'jpeg',
    ownerId: 'local:alice', status: 'queued', progress: 0, outName: 'owned001.png', createdAt: now, updatedAt: now });
  const request = (kind: keyof typeof raw, method: string, url: string, body?: unknown, init: ReqInit = {}) => callPipeline(method, url, {
    ...init, body: body === undefined ? init.body : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...init.headers, authorization: 'Bearer ' + raw[kind] },
  });
  const rpc = async (kind: keyof typeof raw, name: string, args: Record<string, unknown> = {}) => {
    const response = await request(kind, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    return { response, json: response.status === 200 ? await response.json() : null };
  };
  return { ...a, raw, request, rpc, dir };
}

function argsFor(name: string, id = 'owned001') {
  return { id, paste_id: id, job_id: 'job00001', to: 'png', name: 'a.txt', filename: 'a.txt', content: name === 'upload_text' || name === 'update_paste' ? 'replacement' : Buffer.from('synthetic bytes').toString('base64') };
}

describe('token expiry and scope enforcement', () => {
  it('the inventory includes every mutating route and every MCP tool', () => {
    const patterns = mutations.map(([method, url]) => method + ' ' + url
      .replace('owned001', '{id}').replace('a.txt', '{name}').replace('local:alice', '{user_id}').replace('local:bob', '{user_id}').replace('unknown', '{hash}').replace('job00001', '{job_id}'));
    const routes = ROUTES.flatMap(r => r.methods.filter(m => ['POST', 'PATCH', 'DELETE', 'PUT'].includes(m)).map(method => method + ' ' + r.pattern.replace(/\{id:.*\}/g, '{id}')))
      .filter(p => !p.endsWith('/mcp') && !p.endsWith('/api/preview') && !p.endsWith('/unlock') && !p.endsWith('/auth/logout') && !p.endsWith('/static/*')
        // Its own scope, neither read nor write: api/provision.test.ts covers it.
        && !p.endsWith('/api/provision/agents')
        // Takes a Zitadel token, never a Paste one: zitadel-agents.test.ts covers it.
        && !p.endsWith('/auth/zitadel/agent-session')
        // Reader-facing burn-after-reading reveal action: burn-e2ee.test.ts covers it.
        && p !== 'POST /{id}');
    expect(new Set(patterns)).toEqual(new Set(routes));
    expect(new Set([...writeTools, ...readTools])).toEqual(new Set(toolDescriptors().map(t => t.name)));
  });

  it.each(mutations)('read-only admin token cannot %s %s', async (method, url) => {
    const { request, store } = rig();
    const result = await request('read', method, url, { content: 'changed', name: 'changed' });
    expect(result.status).toBe(403);
    expect(await result.text()).toContain('write scope required');
    expect(store.getPaste('owned001').size).toBe(Buffer.byteLength('original'));
    expect(store.listAttachments('owned001')).toEqual([]);
    expect(store.listTokens('local:alice')).toHaveLength(6);
  });

  it.each([true, false])('expired matches unknown exactly on REST and MCP, including open mode=%s', async oauth => {
    const { request, raw, store, dir } = rig(oauth);
    for (const [method, url] of [...mutations.filter(([, p]) => p.startsWith('/api/')), ['GET', '/api/pastes'], ['POST', '/mcp'], ['GET', '/mcp']] as const) {
      const expired = await request('expired', method, url);
      const unknown = await callPipeline(method, url, { headers: { authorization: 'Bearer synthetic-unknown-token' } });
      expect(expired.status, method + ' ' + url).toBe(401);
      expect(unknown.status).toBe(401);
      expect([...expired.headers]).toEqual([...unknown.headers]);
      expect(await expired.text()).toBe(await unknown.text());
    }
    const db = new Database(path.join(dir, DB_FILENAME));
    try { expect(db.prepare('SELECT last_used FROM api_tokens WHERE hash = ?').get(hashToken(raw.expired))).toEqual({ last_used: null }); }
    finally { db.close(); }
    expect(() => store.lookupToken(hashToken(raw.expired))).toThrow('not found');
  });

  it.each(objectMutations)('%s %s keeps private and missing 404 bytes identical', async (method, url) => {
    const { request } = rig();
    for (const kind of ['read', 'full', 'legacy'] as const) {
      const hidden = await request(kind, method, url.replace('owned001', 'hidden01'), { content: 'x' });
      const missing = await request(kind, method, url.replace('owned001', 'missing1'), { content: 'x' });
      expect(hidden.status).toBe(404);
      expect(missing.status).toBe(404);
      expect([...hidden.headers]).toEqual([...missing.headers]);
      expect(await hidden.text()).toBe(await missing.text());
    }
  });

  it.each(writeTools)('read-only token cannot call MCP %s', async name => {
    const { rpc, store } = rig();
    const { response, json } = await rpc('read', name, argsFor(name));
    expect(response.status).toBe(200);
    expect(json.result).toMatchObject({ isError: true, content: [{ text: 'forbidden: write scope required' }] });
    expect(store.getPaste('owned001').size).toBe(8);
    expect(store.listAttachments('owned001')).toEqual([]);
  });

  it.each(['delete_paste', 'update_paste', 'add_attachment', 'delete_attachment'])('MCP %s hides private objects for read, full and legacy tokens', async name => {
    const { rpc } = rig();
    for (const kind of ['read', 'full', 'legacy'] as const) {
      const hidden = await rpc(kind, name, argsFor(name, 'hidden01'));
      const missing = await rpc(kind, name, argsFor(name, 'missing1'));
      expect(hidden.json).toEqual(missing.json);
      expect(hidden.json.result).toMatchObject({ isError: true, content: [{ text: 'paste not found' }] });
    }
  });

  it.each(['read', 'legacy', 'full'] as const)('%s tokens read through REST and every MCP read tool', async kind => {
    const { request, rpc, store, raw } = rig();
    expect((await request(kind, 'GET', '/api/pastes/owned001')).status).toBe(200);
    expect((await request(kind, 'GET', '/api/pastes')).status).toBe(200);
    for (const name of readTools) expect((await rpc(kind, name, argsFor(name))).json.result.isError).not.toBe(true);
    if (kind === 'legacy') expect(store.lookupToken(hashToken(raw.legacy))).toMatchObject({ expiresAt: null, scopes: ['read', 'write'], token: '' });
  });

  it.each(['full', 'legacy'] as const)('%s token retains all REST content mutations and account provisioning', async kind => {
    const { request, store } = rig();
    const created = await request(kind, 'POST', '/api/pastes', { content: 'new paste' });
    expect(created.status).toBe(201);
    expect((await request(kind, 'PATCH', '/api/pastes/owned001', { content: 'edited' })).status).toBe(200);
    const upload = multipartBody([{ name: 'type', value: 'file' }, { name: 'file', filename: 'a.txt', data: Buffer.from('attachment') }]);
    const alias = await request(kind, 'POST', '/api/uploads', undefined, { body: upload.body, headers: { 'content-type': upload.contentType } });
    expect(alias.status).toBe(400);
    expect(await alias.text()).toContain('no multipart boundary');
    expect((await request(kind, 'POST', '/api/pastes', undefined, { body: upload.body, headers: { 'content-type': upload.contentType } })).status).toBe(201);
    expect((await request(kind, 'POST', '/api/pastes/owned001/files', undefined, { body: upload.body, headers: { 'content-type': upload.contentType } })).status).toBe(201);
    expect((await request(kind, 'DELETE', '/api/pastes/owned001/files/a.txt')).status).toBe(204);
    // Text has no convertible video. Reaches the converter's normal validation.
    expect((await request(kind, 'POST', '/api/pastes/owned001/convert', {})).status).toBe(400);
    expect((await request(kind, 'DELETE', '/api/convert/jobs/job00001')).status).toBe(200);
    expect(store.getJob('job00001')?.status).toBe('cancelled');
    expect((await request(kind, 'PATCH', '/api/me', { name: 'Alice' })).status).toBe(200);
    const mint = await request(kind, 'POST', '/api/tokens', { expires_at: 'never', scopes: ['read'] });
    expect(mint.status).toBe(201);
    const token = await mint.json();
    expect((await request(kind, 'DELETE', '/api/tokens/' + token.hash)).status).toBe(204);
    expect((await request(kind, 'POST', '/api/admin/users', { username: 'synthetic-client' })).status).toBe(201);
    const adminMint = await request(kind, 'POST', '/api/admin/users/local:bob/tokens', { scopes: ['read'] });
    expect(adminMint.status).toBe(201);
    const adminToken = await adminMint.json();
    expect((await request(kind, 'DELETE', '/api/admin/users/local:bob/tokens/' + adminToken.hash)).status).toBe(204);
    expect((await request(kind, 'POST', '/api/admin/users/local:bob/deactivate')).status).toBe(200);
    expect((await request(kind, 'POST', '/api/admin/users/local:bob/reactivate')).status).toBe(200);
    expect((await request(kind, 'DELETE', '/api/pastes/owned001')).status).toBe(204);
    expect(() => store.getPaste('owned001')).toThrow();
  });

  it.each(['full', 'legacy'] as const)('%s token retains every MCP mutation', async kind => {
    const { rpc, store } = rig();
    for (const name of writeTools.filter(n => n.startsWith('upload_'))) {
      const result = (await rpc(kind, name, argsFor(name))).json.result;
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(result.structuredContent.id).toBeTruthy();
    }
    for (const name of ['update_paste', 'add_attachment', 'delete_attachment', 'convert_cancel', 'delete_paste']) {
      const result = (await rpc(kind, name, argsFor(name))).json.result;
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
    }
    expect(() => store.getPaste('owned001')).toThrow();
  });

  it('read scope is enforced independently and minting cannot expand scopes', async () => {
    const { request, rpc } = rig();
    for (const kind of ['write', 'empty'] as const) {
      expect((await request(kind, 'GET', '/api/pastes')).status).toBe(403);
      expect((await request(kind, 'GET', '/api/pastes/owned001')).status).toBe(404);
      expect((await request(kind, 'GET', '/owned001/raw')).status).toBe(404);
      for (const name of readTools) expect((await rpc(kind, name, argsFor(name))).json.result.isError).toBe(true);
    }
    expect((await request('write', 'POST', '/api/tokens', {})).status).toBe(403);
    expect((await request('write', 'POST', '/api/admin/users/local:bob/tokens', {})).status).toBe(403);
    expect((await request('write', 'POST', '/api/tokens', { scopes: ['write'] })).status).toBe(201);
    expect(tokenExpiryDays({})).toBe(90);
  });

  it('API mint paths validate policy, apply configured defaults and never disclose raw tokens later', async () => {
    const { request, store } = rig();
    for (const url of ['/api/tokens', '/api/admin/users/local:bob/tokens']) {
      for (const body of [{ expires_at: 'yesterday' }, { scopes: ['admin'] }, { scopes: 'read' }]) expect((await request('full', 'POST', url, body)).status).toBe(400);
      const start = Date.now();
      const result = await request('full', 'POST', url, { scopes: ['read'] });
      expect(result.status).toBe(201);
      const created = await result.json();
      expect(Date.parse(created.expires_at)).toBeGreaterThanOrEqual(start + 7 * 86400000 - 1000);
      expect(Date.parse(created.expires_at)).toBeLessThanOrEqual(Date.now() + 7 * 86400000);
      expect(created.scopes).toEqual(['read']);
      expect(store.lookupToken(created.hash).token).toBe('');
      const listing = await request('full', 'GET', url);
      expect(await listing.text()).not.toContain(created.token);
    }
  });
  it('read denials keep private and missing object responses byte-identical', async () => {
    const { request } = rig();
    for (const kind of ['read', 'legacy', 'full', 'write', 'empty'] as const) {
      for (const suffix of ['', '/files', '/rendered', '/convert']) {
        const hidden = await request(kind, 'GET', '/api/pastes/hidden01' + suffix);
        const missing = await request(kind, 'GET', '/api/pastes/missing1' + suffix);
        expect(hidden.status).toBe(404);
        expect(missing.status).toBe(404);
        expect([...hidden.headers]).toEqual([...missing.headers]);
        expect(await hidden.text()).toBe(await missing.text());
      }
    }
  });

  it('MCP batches and notifications cannot bypass write restrictions', async () => {
    const { request, store } = rig();
    const calls = writeTools.map((name, id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: argsFor(name) } }));
    const result = await request('read', 'POST', '/mcp', calls);
    expect(result.status).toBe(200);
    const replies = await result.json();
    expect(replies).toHaveLength(writeTools.length);
    for (const reply of replies) expect(reply.result).toMatchObject({ isError: true, content: [{ text: 'forbidden: write scope required' }] });
    const notification = await request('read', 'POST', '/mcp', calls.map(({ id: _, ...call }) => call));
    expect(notification.status).toBe(202);
    expect(await notification.text()).toBe('');
    expect(store.getPaste('owned001').size).toBe(8);
    expect(store.listPastes({ ownerId: 'local:alice' })).toHaveLength(1);
    expect(store.listAttachments('owned001')).toEqual([]);
  });

  it('expired private pastes stay indistinguishable from missing objects', async () => {
    const { request, rpc, store } = rig();
    const hidden = store.getPaste('hidden01');
    hidden.expiresAt = new Date(Date.now() - 1000);
    await store.updatePaste(hidden);
    for (const kind of ['full', 'legacy', 'read'] as const) {
      for (const [method, url] of [...objectMutations, ['GET', '/api/pastes/owned001/files']] as const) {
        const a = await request(kind, method, url.replace('owned001', 'hidden01'), { content: 'x' });
        const b = await request(kind, method, url.replace('owned001', 'missing1'), { content: 'x' });
        expect(a.status).toBe(404);
        expect(b.status).toBe(404);
        expect(await a.text()).toBe(await b.text());
      }
      for (const name of ['delete_paste', 'update_paste', 'add_attachment', 'delete_attachment']) {
        const a = await rpc(kind, name, argsFor(name, 'hidden01'));
        const b = await rpc(kind, name, argsFor(name, 'missing1'));
        expect(a.json).toEqual(b.json);
      }
    }
  });

  it.each(['/api/tokens', '/api/admin/users/local:bob/tokens'])('REST %s rejects children that outlive their bearer parent', async url => {
    const { request, raw, store } = rig();
    // The real middleware reads this parent policy from storage on every request.
    store.deleteToken(hashToken(raw.full), 'local:alice');
    const expiry = new Date(Math.floor((Date.now() + 3 * 86400000) / 1000) * 1000);
    createAPIToken(store, 'local:alice', 'limited-parent', raw.full, { expiresAt: expiry, scopes: ['read', 'write'] });
    const count = store.listTokens('local:alice').length + store.listTokens('local:bob').length;
    for (const policy of [{ expires_at: 'never' }, { expires_at: new Date(expiry.getTime() + 1000).toISOString() }, {}]) {
      const denied = await request('full', 'POST', url, { name: 'child', ...policy });
      expect(denied.status).toBe(400);
      expect((await denied.json()).error).toContain('parent token expiry');
    }
    expect(store.listTokens('local:alice').length + store.listTokens('local:bob').length).toBe(count);
    for (const date of [expiry, new Date(expiry.getTime() - 86400000)]) {
      const allowed = await request('full', 'POST', url, { name: 'child', expires_at: date.toISOString(), scopes: ['read'] });
      expect(allowed.status).toBe(201);
      const child = await allowed.json();
      expect(Date.parse(child.expires_at)).toBeLessThanOrEqual(expiry.getTime());
    }
  });

});
