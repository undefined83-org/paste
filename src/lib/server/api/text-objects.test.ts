import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ALICE_U1, call, json, jsonInit, newTestApp } from '../../../../test/helpers';
import { initApp, type App } from '../app';
import { mcpServer } from '../mcp';
import { MemoryObjectStore, pasteObjectKey } from '../storage';
import { load as viewLoad } from '../../../routes/[id=pasteid]/+page.server';
import { actions, load as editLoad } from '../../../routes/[id=pasteid]/edit/+page.server';
import type { PasteResp } from './api';

const BODY = '# Bucket body\n\nUnicode café 🪣 and searchableword.\n';
let restarted: App | null = null;
afterEach(() => { restarted?.store.close(); restarted = null; });

async function create(slug: string, body = BODY) {
  const r = await call('POST', '/api/pastes', jsonInit({ type: 'text', content: body, filename: 'body.md', language: 'md', slug }, ALICE_U1));
  expect(r.status, await r.clone().text()).toBe(201);
  return json<PasteResp>(r);
}

async function tool(name: string, args: Record<string, unknown>) {
  const res = await mcpServer().handle(new Request('http://test.local/mcp', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }), ALICE_U1, { client: 'test' });
  return (await res.json()).result;
}

function event<T = Parameters<typeof viewLoad>[0]>(id: string, suffix = '', body?: string): T {
  const url = new URL(`http://test.local/${id}${suffix}`);
  return {
    url, locals: { identity: ALICE_U1 }, params: { id },
    request: new Request(url, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body }),
  } as unknown as T;
}

describe('text bodies in the bucket', () => {
  it('all readers follow mixed fs/s3 rows, including rollback and edits through PATCH, web and MCP', async () => {
    const mem = new MemoryObjectStore();
    const a = newTestApp({}, { objects: mem, writeToObjects: false });
    await create('text-on-fs');
    restarted = initApp({ ...a.config }, { objects: mem, writeToObjects: true });
    await create('text-on-s3');
    expect(restarted.store.getPaste('text-on-fs').storage).toBe('fs');
    expect(restarted.store.getPaste('text-on-s3').storage).toBe('s3');
    for (const id of ['text-on-fs', 'text-on-s3']) {
      for (const suffix of ['raw', 'dl']) expect(await (await call('GET', `/${id}/${suffix}`)).text()).toBe(BODY);
      const range = await call('GET', `/${id}/raw`, { headers: { Range: 'bytes=0-4' } });
      expect(range.status).toBe(206);
      expect(await range.text()).toBe('# Buc');
      expect((await call('GET', `/api/pastes/${id}`)).status).toBe(200);
      expect(await (await call('GET', `/api/pastes/${id}/rendered`)).text()).toContain('Unicode café');
      const view = await viewLoad(event(id));
      expect(view!.rendered).toContain('Unicode café');
      expect((await viewLoad(event(id, '?render=raw')))!.body).toBe(BODY);
      expect((await editLoad(event(id, '/edit')))!.body).toBe(BODY);
      const got = await tool('get_paste', { id });
      expect(got.structuredContent.content).toBe(BODY);
    }
    const searchById = await (await call('GET', '/api/search?q=text-on-', { identity: ALICE_U1 })).text();
    expect(searchById).toContain('text-on-fs');
    expect(searchById).toContain('text-on-s3');
    const searchBody = await json<{ pastes: unknown[] }>(
      await call('GET', '/api/search?q=searchableword', { identity: ALICE_U1 }),
    );
    expect(searchBody.pastes).toEqual([]);

    const old = restarted.store.getPaste('text-on-s3');
    expect((await call('PATCH', '/api/pastes/text-on-s3', jsonInit({ content: 'patchword' }, ALICE_U1))).status).toBe(200);
    expect(mem.objects.has(pasteObjectKey(old.id, old.blobRef))).toBe(false);
    await expect(actions.default!(event(old.id, '/edit', 'content=webword'))).rejects.toMatchObject({ status: 302 });
    const webSearch = await json<{ pastes: unknown[] }>(
      await call('GET', '/api/search?q=webword', { identity: ALICE_U1 }),
    );
    expect(webSearch.pastes).toEqual([]);
    expect(await (await call('GET', `/${old.id}/raw`)).text()).toBe('webword');
    expect((await tool('update_paste', { id: old.id, content: 'mcpword' })).isError).toBeUndefined();
    expect(await (await call('GET', `/${old.id}/raw`)).text()).toBe('mcpword');
    const mcpSearch = await json<{ pastes: unknown[] }>(
      await call('GET', '/api/search?q=mcpword', { identity: ALICE_U1 }),
    );
    expect(mcpSearch.pastes).toEqual([]);
    const uploaded = await tool('upload_text', { content: 'mcp create', filename: 'mcp.txt' });
    expect(restarted.store.getPaste(uploaded.structuredContent.id).storage).toBe('s3');

    restarted.store.close();
    restarted = initApp({ ...a.config }, { objects: mem, writeToObjects: false });
    expect(await (await call('GET', `/${old.id}/raw`)).text()).toBe('mcpword');
    await create('after-rollback');
    expect(restarted.store.getPaste('after-rollback').storage).toBe('fs');
    expect((await call('PATCH', `/api/pastes/${old.id}`, jsonInit({ content: 'back on disk' }, ALICE_U1))).status).toBe(200);
    expect(restarted.store.getPaste(old.id).storage).toBe('fs');
    expect(await (await call('GET', `/${old.id}/raw`)).text()).toBe('back on disk');
  });

  it('acknowledges the MD5 checked put before create/edit commits, and failed puts leave rows untouched', async () => {
    const mem = new MemoryObjectStore();
    const a = newTestApp({}, { objects: mem });
    let puts = 0;
    mem.failPut = () => { puts++; expect(a.store.pasteIdExists('put-order')).toBe(false); return null; };
    await create('put-order');
    expect(puts).toBe(1);
    const before = a.store.getPaste('put-order');
    mem.failPut = () => {
      expect(a.store.getPaste(before.id)).toEqual(before);
      return null;
    };
    expect((await call('PATCH', `/api/pastes/${before.id}`, jsonInit({ content: 'acknowledged' }, ALICE_U1))).status).toBe(200);
    const committed = a.store.getPaste(before.id);
    const objects = new Map(mem.objects);
    mem.failPut = () => new Error('503 SlowDown');
    const failed = await call('POST', '/api/pastes', jsonInit({ type: 'text', content: 'failure', slug: 'failed-put' }, ALICE_U1));
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: 'internal server error', request_id: 'test' });
    expect(a.store.pasteIdExists('failed-put')).toBe(false);
    expect((await call('PATCH', `/api/pastes/${before.id}`, jsonInit({ content: 'failure', filename: 'changed' }, ALICE_U1))).status).toBe(500);
    await expect(actions.default!(event(before.id, '/edit', 'content=failure&filename=changed'))).rejects.toMatchObject({ status: 500 });
    expect((await tool('update_paste', { id: before.id, content: 'failure', filename: 'changed' })).isError).toBe(true);
    expect((await tool('upload_text', { content: 'failure', slug: 'mcp-failed-put' })).isError).toBe(true);
    expect(a.store.pasteIdExists('mcp-failed-put')).toBe(false);
    expect(a.store.getPaste(before.id)).toEqual(committed);
    expect(mem.objects).toEqual(objects);
    expect(fs.readdirSync(path.join(a.config.dataDir, 'staging'))).toEqual([]);
  });
});
