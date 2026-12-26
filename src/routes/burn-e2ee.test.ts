import fs from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import { create, getMeta } from '#lib/server/api/api.ts';
import { serveRaw } from '#lib/server/api/raw.ts';
import { rendered } from '#lib/server/api/view.ts';
import { anonymous, type Identity } from '#lib/server/auth/identity.ts';
import { McpServer } from '#lib/server/mcp/server.ts';
import { encryptPayload } from '#lib/client/e2ee.ts';
import { load as layoutLoad } from './+layout.server';
import { actions as viewActions, load as viewLoad, type PasteViewData } from './[id=pasteid]/+page.server';
import ViewPage from './[id=pasteid]/+page.svelte';
import { newTestApp } from '../../test/helpers';

const TEST_PUBLIC_URL = 'http://test.local';

const alice: Identity = {
  userId: 'local:alice',
  username: 'alice',
  email: 'alice@example.com',
  name: 'Alice',
  avatarUrl: '',
  isAdmin: false,
  source: 'session',
  tokenScopes: ['read', 'write'],
};

function apiEvent(
  path: string,
  init: RequestInit = {},
  id: Identity = alice,
  params: Record<string, string> = {},
) {
  const url = new URL(TEST_PUBLIC_URL + path);
  return {
    request: new Request(url, init),
    url,
    params,
    locals: { identity: id, requestId: 'req-test' } as App.Locals,
    getClientAddress: () => '127.0.0.1',
  };
}

function webEvent(
  path: string,
  id: Identity = anonymous(),
  opts: {
    params?: Record<string, string>;
    method?: string;
    locals?: App.Locals;
    headers?: Record<string, string>;
  } = {},
) {
  const url = new URL(TEST_PUBLIC_URL + path);
  const headersSet: Record<string, string> = {};
  const locals = opts.locals ?? ({ identity: id, requestId: 'req-web' } as App.Locals);
  return {
    url,
    params: opts.params ?? {},
    locals,
    request: new Request(url, { method: opts.method ?? 'GET', headers: opts.headers }),
    cookies: { get: () => undefined, set: () => {} },
    setHeaders: (h: Record<string, string>) => Object.assign(headersSet, h),
    getClientAddress: () => '127.0.0.1',
    _headers: headersSet,
  };
}

async function thrown(fn: () => unknown): Promise<{ status?: number } | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    return e as { status?: number };
  }
}

describe('burn-after-reading & view-limit links (paste#40)', () => {
  it('validates max_views bounds on POST /api/pastes (JSON and raw text)', async () => {
    newTestApp();
    for (const bad of [0, -1, 101]) {
      const res = await create(
        apiEvent('/api/pastes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'hello', max_views: bad }),
        }),
      );
      expect(res.status).toBe(400);
    }
    const badText = await create(
      apiEvent('/api/pastes?max_views=101', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: 'hello',
      }),
    );
    expect(badText.status).toBe(400);
  });

  it('HEAD /{id}/raw never consumes a view; GET consumes and burns DB + blob cleanly', async () => {
    const a = newTestApp();
    const res = await create(
      apiEvent('/api/pastes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'burn-once-secret', filename: 'once.txt', max_views: 1 }),
      }),
    );
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string; max_views: number; views_remaining: number };
    expect(created.max_views).toBe(1);
    expect(created.views_remaining).toBe(1);

    const row = a.store.getPaste(created.id);
    const blobPath = a.store.blobPathFor(row.id, row.blobRef);
    expect(fs.existsSync(blobPath)).toBe(true);

    // HEAD does not consume a view.
    const headRes = await serveRaw(false)(
      apiEvent(`/${created.id}/raw`, { method: 'HEAD' }, anonymous(), { id: created.id }),
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('cache-control')).toBe('no-store');
    expect(headRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(a.store.getPaste(created.id).viewsUsed).toBe(0);

    // First GET succeeds and burns the paste + blob.
    const get1 = await serveRaw(false)(
      apiEvent(`/${created.id}/raw`, { method: 'GET' }, anonymous(), { id: created.id }),
    );
    expect(get1.status).toBe(200);
    expect(await get1.text()).toBe('burn-once-secret');
    expect(a.store.pasteIdExists(created.id)).toBe(false);
    expect(fs.existsSync(blobPath)).toBe(false);

    // Subsequent GET returns 404.
    const get2 = await serveRaw(false)(
      apiEvent(`/${created.id}/raw`, { method: 'GET' }, anonymous(), { id: created.id }),
    );
    expect(get2.status).toBe(404);
  });

  it('GET /api/pastes/{id} enforces concurrent view limits atomically', async () => {
    const a = newTestApp();
    const res = await create(
      apiEvent('/api/pastes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'two-views', max_views: 2 }),
      }),
    );
    const created = (await res.json()) as { id: string };

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        getMeta(apiEvent(`/api/pastes/${created.id}`, { method: 'GET' }, alice, { id: created.id })),
      ),
    );
    const ok = results.filter((r) => r.status === 200);
    const gone = results.filter((r) => r.status === 404);
    expect(ok).toHaveLength(2);
    expect(gone).toHaveLength(3);
    expect(a.store.pasteIdExists(created.id)).toBe(false);
  });

  it('web GET /{id} shows bot-safe reveal gate without burning; POST ?/reveal burns atomically', async () => {
    const a = newTestApp();
    const created = (await (
      await create(
        apiEvent('/api/pastes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'secret-body-text', filename: 'classified.txt', max_views: 1 }),
        }),
      )
    ).json()) as { id: string };

    // Multiple GETs (bots / previews) never consume a view or expose title/body.
    for (let i = 0; i < 3; i++) {
      const ev = webEvent(`/${created.id}`, anonymous(), { params: { id: created.id } });
      const data = { ...(await layoutLoad(ev as never)), ...(await viewLoad(ev as never)) };
      expect(ev._headers['X-Robots-Tag']).toBe('noindex, nofollow');
      expect(ev._headers['Cache-Control']).toBe('no-store');
      expect('burnGate' in data && data.burnGate?.remaining).toBe(1);
      const html = render(ViewPage, { props: { data: data as never, form: null } }).body;
      expect(html).toContain('Open once &amp; delete?');
      expect(html).toContain('Reveal &amp; burn');
      expect(html).not.toContain('secret-body-text');
      expect(html).not.toContain('classified.txt');
    }
    expect(a.store.getPaste(created.id).viewsUsed).toBe(0);

    // POST ?/reveal consumes 1 view, returns revealed paste, and deletes DB + blob.
    const postEv = webEvent(`/${created.id}?/reveal`, anonymous(), {
      params: { id: created.id },
      method: 'POST',
    });
    const actionRes = (await viewActions.reveal(postEv as never)) as {
      revealed: { body: string; burnState: { burned: boolean; remaining: number } };
    };
    expect(actionRes.revealed.body).toBe('secret-body-text');
    expect(actionRes.revealed.burnState.burned).toBe(true);
    expect(actionRes.revealed.burnState.remaining).toBe(0);
    expect(a.store.pasteIdExists(created.id)).toBe(false);

    // Same-request no-JS load() receives locals.revealedPaste instead of 404.
    const sameReqData = { ...(await layoutLoad(postEv as never)), ...(await viewLoad(postEv as never)) };
    const revealedHtml = render(ViewPage, { props: { data: sameReqData as never, form: null } }).body;
    expect(revealedHtml).toContain('secret-body-text');
    expect(revealedHtml).toContain('Burned');

    // Reloading afterwards returns 404.
    const nextEv = webEvent(`/${created.id}`, anonymous(), { params: { id: created.id } });
    const err = await thrown(() => viewLoad(nextEv as never));
    expect(err?.status).toBe(404);
  });

  it('MCP upload_text accepts max_views and get_paste consumes and burns', async () => {
    const a = newTestApp();
    const mcp = new McpServer({
      store: a.store,
      publicUrl: TEST_PUBLIC_URL,
      maxBody: 1 << 20,
      issuer: '',
    });
    const call = async (name: string, args: Record<string, unknown>) => {
      const req = new Request(`${TEST_PUBLIC_URL}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      const res = await mcp.handle(req, alice);
      return (await res.json()) as {
        result: { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };
      };
    };

    const bad = await call('upload_text', { content: 'hi', max_views: 0 });
    expect(bad.result.isError).toBe(true);

    const up = await call('upload_text', { content: 'mcp-burn-body', max_views: 2 });
    expect(up.result.isError).toBeUndefined();
    const meta = up.result.structuredContent!;
    const id = String(meta.id);
    expect(meta.max_views).toBe(2);
    expect(meta.views_remaining).toBe(2);

    const g1 = await call('get_paste', { id });
    expect(g1.result.structuredContent?.views_remaining).toBe(1);
    expect(g1.result.structuredContent?.content).toBe('mcp-burn-body');

    const g2 = await call('get_paste', { id });
    expect(g2.result.structuredContent?.views_remaining).toBe(0);
    expect(g2.result.structuredContent?.content).toBe('mcp-burn-body');
    expect(a.store.pasteIdExists(id)).toBe(false);

    const g3 = await call('get_paste', { id });
    expect(g3.result.isError).toBe(true);
    expect(g3.result.content[0].text).toContain('paste not found');
  });
});

describe('browser E2EE pastes (paste#40)', () => {
  it('stores ciphertext only, skips secret redaction, disables Markdown, and forces noindex', async () => {
    const a = newTestApp({ secretRedactionEnabled: true });
    // Even if ciphertext contains secret-looking strings, server must not alter ciphertext.
    const fakeToken = ['ghp', '1234567890abcdef1234567890abcdef1234'].join('_');
    const { envelope } = await encryptPayload({
      filename: 'tokens.md',
      language: 'md',
      content: `# Secrets\nGITHUB_TOKEN=${fakeToken}`,
    });

    const nonText = await create(
      apiEvent('/api/pastes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'image', content: envelope, encrypted: true }),
      }),
    );
    expect(nonText.status).toBe(400);

    const res = await create(
      apiEvent('/api/pastes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'text',
          content: envelope,
          filename: 'encrypted.txt',
          visibility: 'public',
          encrypted: true,
        }),
      }),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string; encrypted: boolean; redactions_count?: number };
    expect(body.encrypted).toBe(true);
    expect(body.redactions_count).toBeUndefined();

    // Stored blob is exact opaque ciphertext.
    const stored = (await a.store.readPasteHead(a.store.getPaste(body.id), 1 << 20)).toString('utf8');
    expect(stored).toBe(envelope);

    // Server-side Markdown rendering is disabled.
    const mdRes = await rendered(
      apiEvent(`/api/pastes/${body.id}/rendered`, { method: 'GET' }, anonymous(), { id: body.id }),
    );
    expect(mdRes.status).toBe(400);

    // Web viewer forces noindex, generic meta, and E2EE eyebrow (zero green banner).
    const ev = webEvent(`/${body.id}`, anonymous(), { params: { id: body.id } });
    const view = (await viewLoad(ev as never)) as PasteViewData;
    const data = { ...(await layoutLoad(ev as never)), ...view };
    expect(ev._headers['X-Robots-Tag']).toBe('noindex, nofollow');
    expect(view.meta.title).toBe('Encrypted paste');
    expect(view.meta.description).toBe('');
    const html = render(ViewPage, { props: { data: data as never } }).body;
    expect(html).toContain('eyebrow-e2ee');
    expect(html).toContain('Copy link + #key');
  });
});
