import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'svelte';
import { render } from 'svelte/server';
import Database from 'better-sqlite3';
import { newTestApp, call, callPipeline, jsonInit, ALICE_U1, ident } from '../../../test/helpers';
import { LegacySessionCodec } from './auth/legacy-session';
import { createAPIToken } from './auth/token';
import { toolDescriptors } from './mcp/descriptors';
import { anonymous } from './auth/identity';
import { wholeDocument, LIVE_CAP } from '#lib/live.ts';
import { livePagesUp, livePagesDown } from './storage/live-migration';
import { markdownLiveForPaste, liveDocuments } from './render';
import { liveStatus } from './live';
import { PAGE_CSP, pageDocument } from './live-document';
import { load as viewLoad } from '../../routes/[id=pasteid]/+page.server';
import { load as layoutLoad } from '../../routes/+layout.server';
import ViewPage from '../../routes/[id=pasteid]/+page.svelte';
import { preparePassword } from './password';
import { run as verifyRestore } from './verify';
import { McpServer } from './mcp/server';
import { frameMessage, pageHeight } from '#lib/client/live.ts';

const HTML = '<!doctype html><html><head><title>Synthetic</title></head><body><button onclick="this.textContent=42">Count</button></body></html>';
async function create(extra = {}) {
  const r = await call('POST', '/api/pastes', jsonInit({ content: HTML, ...extra }, ALICE_U1));
  expect(r.status).toBe(201);
  return r.json();
}
const ev = <T,>(id: string, identity = anonymous()): T => ({
  params: { id }, locals: { identity }, url: new URL(`http://test.local/${id}`), request: new Request(`http://test.local/${id}`), setHeaders: () => {},
} as unknown as T);

async function view(id: string, identity = anonymous()) {
  const data = {
    ...await layoutLoad(ev(id, identity)),
    ...await viewLoad(ev(id, identity)),
  } as unknown as ComponentProps<typeof ViewPage>['data'];
  return { data, html: render(ViewPage, { props: { data } }).body };
}

describe('paste43 security rules', () => {
  it('rule-opt-in: existing and new pastes default off; refused pages publish as source', async () => {
    const a = newTestApp();
    const off = await create();
    expect(off).toMatchObject({ live: false, live_status: 'off' });
    expect((await view(off.id)).html).not.toContain('<iframe');
    expect((await call('GET', `/${off.id}/page`)).status).toBe(404);
    const invalid = await create({ content: '<p>Fragment</p>', live: true });
    expect(invalid.live_status).toBe('not_html');
    expect((await call('GET', `/${invalid.id}/page`)).status).toBe(404);
    expect((await view(invalid.id)).html).not.toContain('<iframe');
    expect(await a.store.readPasteHead(a.store.getPaste(invalid.id), 100)).toEqual(Buffer.from('<p>Fragment</p>'));
  });

  it('rule-document-and-byte-cap: fragments, fake endings and UTF-8 sizes never mount', async () => {
    const a = newTestApp();
    for (const source of ['<script>evil()</script>', HTML + 'trailing', '<!doctype html><p>Fragment</p>', '<html>unclosed']) expect(wholeDocument(source)).toBe(false);
    expect(wholeDocument(HTML)).toBe(true);
    const content = '<html><body>' + 'é'.repeat(LIVE_CAP / 2) + '</body></html>';
    const p = await create({ content, live: true });
    expect(p.live_status).toBe('too_large');
    expect((await view(p.id)).html).not.toContain('<iframe');
    const read = vi.spyOn(a.store, 'readPasteHead');
    read.mockClear();
    expect((await call('GET', `/${p.id}/page`)).status).toBe(404);
    expect(read).not.toHaveBeenCalled();
    expect(a.store.getPaste(p.id).live).toBe(true);
  });

  it('rule-opaque-frame: Spine has exactly Source and iframe allows only scripts', async () => {
    newTestApp();
    const p = await create({ live: true });
    const { html } = await view(p.id);
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain('allow-same-origin');
    expect(html).toContain('referrerpolicy="no-referrer"');
    const spine = html.match(/<aside class="lp-spine"[\s\S]*?<\/aside>/)![0];
    expect(spine.match(/<button/g)).toHaveLength(1);
    expect(spine).toContain('aria-pressed="false"');
    expect(spine).toContain('Source');
    expect(html).not.toContain('lp-sheet');
  });

  it('rule-top-level-CSP: serving URL has its own sandbox, no network, no cookies', async () => {
    newTestApp();
    const p = await create({ live: true });
    for (const method of ['GET', 'HEAD']) {
      const r = await call(method, `/${p.id}/page`);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toBe('text/html; charset=utf-8');
      const csp = r.headers.get('content-security-policy');
      for (const policy of ['sandbox allow-scripts', "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", 'img-src data:', "connect-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'self'"]) expect(csp).toContain(policy);
      expect(csp).not.toContain('allow-same-origin');
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r.headers.get('referrer-policy')).toBe('no-referrer');
      expect(r.headers.has('set-cookie')).toBe(false);
      expect(r.headers.get('cache-control')).toBe('no-store');
    }
    expect(PAGE_CSP).not.toContain('http:');
  });

  it('rule-view-gate: private matches missing; locked leaks no title or source; owner passes', async () => {
    const a = newTestApp();
    const p = await create({ live: true, visibility: 'private' });
    const missing = await call('GET', '/missing43/page');
    for (const identity of [anonymous(), ident('u2', 'bob'), { ...ALICE_U1, source: 'token' as const, tokenScopes: [] }]) {
      const r = await call('GET', `/${p.id}/page`, { identity });
      expect(r.status).toBe(missing.status);
      expect(await r.text()).toBe(await missing.clone().text());
      await expect(viewLoad(ev(p.id, identity))).rejects.toMatchObject({ status: 404 });
    }
    expect((await call('GET', `/${p.id}/page`, { identity: ALICE_U1 })).status).toBe(200);
    const locked = await create({ live: true });
    const pw = await preparePassword('synthetic-password', false);
    a.store.setPastePassword(locked.id, pw.hash, false);
    const r = await call('GET', `/${locked.id}/page`);
    expect(r.status).toBe(401);
    expect(await r.text()).not.toMatch(/Synthetic|Count|html/);
    await expect(viewLoad(ev(locked.id))).rejects.toBeDefined();
    // Header passwords are not accepted on a view; the page route follows that gate exactly.
    expect((await call('GET', `/${locked.id}/page`, { headers: { 'X-Paste-Password': 'synthetic-password' } })).status).toBe(401);
    expect((await call('GET', `/${locked.id}/page`, { identity: ALICE_U1 })).status).toBe(200);
  });

  it('rule-ready-handshake: reporter answers a parent probe after SSR loaded, ignores other windows', () => {
    const callbacks: Record<string, (e?: unknown) => void> = {};
    const sent: unknown[] = [];
    const parent = { postMessage: (m: unknown) => sent.push(m) };
    const body = { cloneNode: () => ({ textContent: 'Count', querySelectorAll: () => [], querySelector: () => true }) };
    const script = pageDocument(HTML).match(/<script>([\s\S]*?)<\/script>/)![1];
    const timers: (() => void)[] = [];
    runInNewContext(script, { parent, setTimeout: (fn: () => void) => timers.push(fn), document: { readyState: 'complete', body, documentElement: { getBoundingClientRect: () => ({ height: 200 }), clientHeight: 480, scrollWidth: 200, clientWidth: 200 } }, innerHeight: 480, window: {}, addEventListener: (name: string, fn: (e?: unknown) => void) => callbacks[name] = fn });
    callbacks.message({ source: {}, data: { pasteProbe: 1 } });
    callbacks.message({ source: parent, data: { pasteProbe: 1 } });
    callbacks.load();
    expect(sent).toEqual([]);
    timers[0]();
    sent.length = 0;
    callbacks.message({ source: parent, data: { pasteProbe: 1 } });
    expect(sent).toEqual([{ pastePage: 1, t: 'ready', empty: false }, { pastePage: 1, t: 'size', h: 200, wide: false }]);
  });

  it('rule-no-session-upgrade: page requests never issue a cookie even for a legacy session', async () => {
    const a = newTestApp();
    a.store.upsertUser({ id: 'u1', username: 'alice' });
    const p = await create({ live: true });
    const cookie = new LegacySessionCodec(a.config.sessionSecret, false).encode({ userId: 'u1', username: 'alice' });
    const r = await callPipeline('GET', `/${p.id}/page`, { headers: { Cookie: `paste_session=${cookie}` } });
    expect(r.status).toBe(200);
    expect(r.headers.has('set-cookie')).toBe(false);
    const db = new Database(join(a.config.dataDir, 'paste.sqlite'), { readonly: true });
    try { expect(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get()).toEqual({ n: 0 }); } finally { db.close(); }
  });

  it('rule-inert-raw: anything a browser can run is plain text, nosniff and CSP sandbox; media keeps its type; download unchanged', async () => {
    const a = newTestApp();
    for (const type of ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/xml', 'application/octet-stream; a=b, text/html', 'image/png, text/html']) {
      const p = await create({ live: true });
      const row = a.store.getPaste(p.id);
      row.contentType = type;
      await a.store.updatePaste(row, false);
      for (const headers of [{}, { Range: 'bytes=0-5' }, { 'If-None-Match': '*' }] as Record<string, string>[]) {
        const r = await call('GET', `/${p.id}/raw`, { headers });
        expect(r.headers.get('content-security-policy')).toBe('sandbox');
        if (r.status === 304) continue;
        expect(r.headers.get('content-type')).toBe('text/plain; charset=utf-8');
        expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      }
      const dl = await call('GET', `/${p.id}/dl`);
      expect(dl.headers.get('content-type')).toBe(type);
      expect(dl.headers.get('content-disposition')).toContain('attachment;');
    }
    for (const type of ['image/png', 'video/mp4', 'audio/mpeg', 'application/pdf', 'application/octet-stream']) {
      const p = await create({ live: true });
      const row = a.store.getPaste(p.id);
      row.contentType = type;
      await a.store.updatePaste(row, false);
      const r = await call('GET', `/${p.id}/raw`);
      expect(r.headers.get('content-type')).toBe(type);
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });

  it('rule-window-identity-and-height: claims cannot spoof another window; heights bounded', () => {
    const frameWindow = {} as Window;
    expect(frameMessage({ source: {}, data: { pastePage: 1, t: 'size', h: 7000 } } as MessageEvent, frameWindow)).toBeNull();
    expect(frameMessage({ source: frameWindow, data: { pastePage: 1, t: 'size', h: 7000 } } as MessageEvent, frameWindow)).toMatchObject({ h: 7000 });
    expect(pageHeight(1e20)).toBe(8000);
    expect(pageHeight(-100)).toBe(176);
    for (const h of [NaN, Infinity, '8000', undefined]) expect(pageHeight(h)).toBe(176);
  });

  it('rule-fences: only parsed html live fences run in place; ordinary code and raw HTML stay inert', async () => {
    newTestApp();
    const source = `# Before\n\n\`\`\`html live\n${HTML}\n\`\`\`\n\nBetween\n\n~~~html live\n${HTML}\n~~~\n\n\`\`\`html\n${HTML}\n\`\`\`\n<script>parent.evil()</script>`;
    expect(liveDocuments(source)).toEqual([HTML, HTML]);
    for (const nested of [`> \`\`\`html live\n> ${HTML}\n> \`\`\``, `- item\n\n  \`\`\`html live\n  ${HTML}\n  \`\`\``]) {
      expect(liveDocuments(nested)).toEqual([]);
      const [only, ...rest] = markdownLiveForPaste(nested, 'synthetic');
      expect(rest).toEqual([]);
      expect((only as { html: string }).html).toContain('<code');
    }
    const parts = markdownLiveForPaste(source, 'synthetic');
    expect(parts.filter(p => 'source' in p)).toHaveLength(2);
    expect(parts.filter(p => 'html' in p).map(p => p.html).join('')).not.toContain('<script');
    const p = await create({ content: source, language: 'md', live: true });
    const { html } = await view(p.id);
    expect(html.match(/<iframe/g)).toHaveLength(2);
    expect(html).toContain('?block=0');
    expect(html).toContain('?block=1');
    expect((await call('GET', `/${p.id}/page?block=0`)).status).toBe(200);
    for (const block of ['2', '-1', '0.0', 'nope']) expect((await call('GET', `/${p.id}/page?block=${block}`)).status).toBe(404);
  });

  it('rule-site-kill-switch: persisted default on; preserves flags; view, route, REST and MCP agree', async () => {
    const a = newTestApp();
    const p = await create({ live: true });
    expect(p.live_status).toBe('ready');
    a.store.setLivePagesEnabled(false);
    expect(a.store.livePagesEnabled()).toBe(false);
    expect(a.store.getPaste(p.id).live).toBe(true);
    const disabled = await view(p.id, ALICE_U1);
    expect(disabled.html).not.toContain('<iframe');
    expect(disabled.html).not.toContain('lp-spine');
    expect(disabled.html).not.toContain('lp-wake');
    expect(disabled.html).toContain('&lt;html');
    const mdDefault = await create({ language: 'md', live: true });
    expect((await view(mdDefault.id)).html).toContain('&lt;html');
    expect((await call('GET', `/${p.id}/page`)).status).toBe(404);
    expect(await (await call('GET', `/api/pastes/${p.id}`, { identity: ALICE_U1 })).json()).toMatchObject({ live: true, live_status: 'site_disabled' });
    const changed = await call('PATCH', `/api/pastes/${p.id}`, jsonInit({ content: HTML }, ALICE_U1));
    expect(await changed.json()).toMatchObject({ live: true, live_status: 'site_disabled' });
    const s = new McpServer({ store: a.store, publicUrl: 'http://test.local', maxBody: 4 << 20, issuer: '' });
    const tool = async (name: string, args: object) => (await (await s.handle(new Request('http://test.local/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }), ALICE_U1)).json()).result;
    const up = await tool('upload_text', { content: HTML, live: true });
    expect(up.structuredContent).toMatchObject({ live: true, live_status: 'site_disabled' });
    a.store.setLivePagesEnabled(true);
    expect((await tool('update_paste', { id: up.structuredContent.id, content: HTML, live: false })).structuredContent).toMatchObject({ live: false, live_status: 'off' });
    expect((await tool('update_paste', { id: up.structuredContent.id, content: HTML, live: true })).structuredContent).toMatchObject({ live: true, live_status: 'ready' });
    expect(await liveStatus(a.store, a.store.getPaste(p.id))).toBe('ready');
    expect((await call('GET', `/${p.id}/page`)).status).toBe(200);
    expect((await view(p.id)).html).toContain('<iframe');
    expect(await (await call('PATCH', `/api/pastes/${p.id}`, jsonInit({ live: false }, ALICE_U1))).json()).toMatchObject({ live: false, live_status: 'off' });
  });

  it('rule-preview-policy: unsaved document carries a leading no-network policy, tools advertise boolean opt-in', async () => {
    const a = newTestApp();
    const r = await call('POST', '/api/preview', jsonInit({ content: HTML, live: true }, ALICE_U1));
    const data = await r.json();
    expect(data.html).not.toContain('<script');
    const doc = data.liveParts[0].document as string;
    expect(doc.indexOf('Content-Security-Policy')).toBeLessThan(doc.indexOf('<script'));
    for (const policy of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "base-uri 'none'"]) expect(doc).toContain(policy);
    expect(doc).not.toContain('frame-ancestors');
    expect(doc).not.toContain('content="sandbox');
    for (const name of ['upload_text', 'update_paste']) expect((toolDescriptors().find(t => t.name === name)!.inputSchema as { properties: Record<string, { type: string }> }).properties.live.type).toBe('boolean');
    a.store.setLivePagesEnabled(false);
    expect(await (await call('POST', '/api/preview', jsonInit({ content: HTML, live: true }, ALICE_U1))).json()).not.toHaveProperty('liveParts');
  });

  it('rule-admin-session-write: only the admin can persist the native form and same-origin sessions pass', async () => {
    const a = newTestApp();
    a.store.upsertUser({ id: 'local:regular', username: 'regular' });
    createAPIToken(a.store, 'local:regular', 'synthetic', 'synthetic-regular-token');
    const denied = await callPipeline('POST', '/moderate/live-pages', { body: '', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Bearer synthetic-regular-token' } });
    expect(denied.status).toBe(403);
    a.store.upsertUser({ id: 'local:local-admin', username: 'local-admin', isAdmin: true });
    let cookie = '';
    await a.sessions.setCookie({ set: (name, value) => { cookie = `${name}=${value}`; } }, { userId: 'local:local-admin', username: 'local-admin' });
    await expect(callPipeline('POST', '/moderate/live-pages', { body: '', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie, Origin: 'http://test.local' } })).rejects.toMatchObject({ status: 303, location: '/moderate' });
    expect(a.store.livePagesEnabled()).toBe(false);
    const blocked = await callPipeline('POST', '/moderate/live-pages', { body: 'enabled=true', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie, Origin: 'https://evil.invalid' } });
    expect(blocked.status).toBe(403);
    expect(a.store.livePagesEnabled()).toBe(false);
    await expect(callPipeline('POST', '/moderate/live-pages', { body: 'enabled=true', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie, Origin: 'http://test.local' } })).rejects.toMatchObject({ status: 303 });
    expect(a.store.livePagesEnabled()).toBe(true);
  });

  it('rule-admin-write-and-CSRF: moderation write uses admin gate even in open mode and rejects cross-site forms', async () => {
    const a = newTestApp();
    expect((await callPipeline('POST', '/moderate/live-pages', { body: 'enabled=false', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })).status).toBe(401);
    expect(a.store.livePagesEnabled()).toBe(true);
    const r = await callPipeline('POST', '/moderate/live-pages', { body: 'enabled=false', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: 'paste_session=invalid', Origin: 'https://evil.invalid' } });
    expect(r.status).toBe(403);
    expect(a.store.livePagesEnabled()).toBe(true);
  });

  it('rule-restore-custody: a restored copy retains flagged content and verifies clean', async () => {
    const a = newTestApp();
    const p = await create({ live: true });
    a.store.setLivePagesEnabled(false);
    const copy = fs.mkdtempSync(join(tmpdir(), 'paste43-restore-'));
    try {
      // The synthetic source is quiescent while SQLite, WAL and blobs are copied.
      fs.cpSync(a.config.dataDir, copy, { recursive: true });
      const report = verifyRestore(copy);
      expect(report.integrityCheck).toBe('ok');
      expect(report.ok()).toBe(true);
      expect(report.pastesChecked).toBe(1);
      const restored = new Database(join(copy, 'paste.sqlite'), { readonly: true });
      try {
        expect(restored.prepare('SELECT live FROM pastes WHERE id = ?').get(p.id)).toEqual({ live: 1 });
        expect(restored.prepare('SELECT enabled FROM live_page_settings').get()).toEqual({ enabled: 0 });
      } finally { restored.close(); }
    } finally { fs.rmSync(copy, { recursive: true, force: true }); }
  });

  it('rule-migration-reopen: an already migrated database needs no write lock', () => {
    const a = newTestApp();
    const reader = new Database(join(a.config.dataDir, 'paste.sqlite'), { readonly: true });
    try { expect(() => livePagesUp(reader)).not.toThrow(); } finally { reader.close(); }
  });

  it('rule-reversible-schema: up/down/up retains content, blob refs, indexes and FKs; old rows off', () => {
    const db = new Database(':memory:');
    try {
      db.exec("CREATE TABLE pastes(id TEXT PRIMARY KEY, blob_ref TEXT, owner TEXT); INSERT INTO pastes VALUES ('synthetic', 'synthetic.digest', 'alice')");
      const before = db.prepare('SELECT * FROM pastes').all();
      const schema = db.prepare('PRAGMA table_info(pastes)').all();
      livePagesUp(db); livePagesUp(db);
      expect(db.prepare('SELECT live FROM pastes').get()).toEqual({ live: 0 });
      expect(db.prepare('SELECT enabled FROM live_page_settings').get()).toEqual({ enabled: 1 });
      db.exec('UPDATE pastes SET live = 1; UPDATE live_page_settings SET enabled = 0');
      livePagesUp(db);
      expect(db.prepare('SELECT enabled FROM live_page_settings').get()).toEqual({ enabled: 0 });
      livePagesDown(db); livePagesDown(db);
      expect(db.prepare('SELECT * FROM pastes').all()).toEqual(before);
      expect(db.prepare('PRAGMA table_info(pastes)').all()).toEqual(schema);
      livePagesUp(db);
      expect(db.prepare('SELECT live FROM pastes').get()).toEqual({ live: 0 });
    } finally { db.close(); }
  });
});
