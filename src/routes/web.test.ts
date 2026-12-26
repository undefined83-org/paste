// Port of internal/web/*_test.go (markdown_test, rail_toggle_test,
// keyboard_access_test, public_host_test, self_hosted_fonts_test).
//
// Go rendered a page by running the handler + html/template. Here a page is
// the route's load function(s) plus the Svelte component rendered with
// svelte/server, which is what SvelteKit's SSR does for a request.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import { createRawSnippet, type Component, type ComponentProps } from 'svelte';
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { newTestApp, ALICE_U1 } from '../../test/helpers';
import type { Identity } from '#lib/server/auth/identity.ts';
import { isMarkdown, type Paste, type Store } from '#lib/server/storage/index.ts';
import { renderMarkdown } from '#lib/server/render.ts';

import { load as layoutLoad, type BaseData } from './+layout.server';
import Layout from './+layout.svelte';
import IndexPage from './+page.svelte';
import { load as viewLoad } from './[id=pasteid]/+page.server';
import ViewPage from './[id=pasteid]/+page.svelte';
import { load as editLoad, actions as editActions } from './[id=pasteid]/edit/+page.server';
import EditPage from './[id=pasteid]/edit/+page.svelte';
import { actions as deleteActions } from './[id=pasteid]/delete/+page.server';
import { load as loginLoad } from './auth/login/+page.server';
import LoginPage from './auth/login/+page.svelte';
import { load as moderateLoad } from './moderate/+page.server';
import ModeratePage from './moderate/+page.svelte';
import { load as agentLoad } from './agents/[name]/+page.server';
import AgentPage from './agents/[name]/+page.svelte';
import { load as accountLoad } from './account/+page.server';
import AccountPage from './account/+page.svelte';
import { load as mineLoad } from './mine/+page.server';
import MinePage from './mine/+page.svelte';
import { load as searchLoad } from './search/+page.server';
import { actions as tokenActions } from './account/+page.server';
import { POST as oldTokenPost } from './account/tokens/+server';
import { Middleware } from '#lib/server/auth/middleware.ts';
import { createAPIToken } from '#lib/server/auth/token.ts';
import { newToken } from '#lib/server/id.ts';

const ROOT = path.resolve(__dirname, '../..');
type AnyEvent = Record<string, unknown>;

function ev<T>(pathAndQuery: string, identity: Identity, extra: AnyEvent = {}): T {
  const url = new URL('http://test.local' + pathAndQuery);
  return { url, locals: { identity }, params: {}, request: new Request(url), setHeaders: () => {}, ...extra } as unknown as T;
}

async function page<P extends Record<string, unknown>>(
  component: Component<P>,
  pathAndQuery: string,
  identity: Identity,
  load?: (e: never) => unknown,
  params: AnyEvent = {},
) {
  const data = {
    ...(await layoutLoad(ev(pathAndQuery, identity, { params }))),
    ...(load ? await (load as (e: unknown) => Promise<Record<string, unknown>>)(ev(pathAndQuery, identity, { params })) : {}),
  };
  return render(component as unknown as Component<{ data: unknown }>, { props: { data } }).body;
}

/** Go: seedPaste. */
function seedPaste(st: Store, p: Partial<Paste> & { id: string }, body: string) {
  const w = st.putBlob(p.id, body);
  st.createPaste({ visibility: 'unlisted', ownerId: '', ...p, size: Buffer.byteLength(body), blobRef: w.ref });
}

/** Go: newViewTestRig — PUBLIC_URL http://test.local, identity u1/alice. */
function rig() {
  return newTestApp().store;
}

const viewPage = (id: string, query = '', identity = ALICE_U1) =>
  page(ViewPage, `/${id}${query}`, identity, viewLoad, { id });

// ── markdown_test.go ────────────────────────────────────────────────────

describe('markdown_test.go', () => {
  it('TestIsMarkdown', () => {
    const cases: [string, Partial<Paste> | null, boolean][] = [
      ['nil paste', null, false],
      ['non-text kind', { kind: 'image', language: 'md' }, false],
      ['language md', { kind: 'text', language: 'md' }, true],
      ['language markdown', { kind: 'text', language: 'markdown' }, true],
      ['language uppercase', { kind: 'text', language: 'MD' }, true],
      ['filename .md', { kind: 'text', filename: 'README.md' }, true],
      ['filename .markdown', { kind: 'text', filename: 'notes.markdown' }, true],
      ['filename .txt', { kind: 'text', filename: 'notes.txt' }, false],
      ['content-type text/markdown', { kind: 'text', contentType: 'text/markdown' }, true],
      ['content-type text/plain', { kind: 'text', contentType: 'text/plain' }, false],
      ['none of the above', { kind: 'text', language: 'go' }, false],
    ];
    for (const [name, p, want] of cases) {
      const full = p && ({ filename: '', language: '', contentType: '', ...p } as Paste);
      expect(isMarkdown(full), name).toBe(want);
    }
  });

  it('TestRenderMarkdownBasics', () => {
    const got = renderMarkdown('# Heading\n\nA *paragraph* with [a link](https://example.com).\n\n```go\nfmt.Println("hi")\n```\n');
    for (const want of ['<h1', '>Heading', '<em>paragraph</em>', 'href="https://example.com"', '<pre><code class="language-go">']) {
      expect(got, want).toContain(want);
    }
  });

  it('TestRenderMarkdownSanitizesScripts', () => {
    const got = renderMarkdown(`Hello

<script>alert('xss')</script>

<img src="x" onerror="alert(1)">

[evil](javascript:alert('xss'))
`).toLowerCase();
    for (const banned of ['<script', 'onerror=', 'javascript:']) expect(got).not.toContain(banned);
  });

  it('TestRenderMarkdownGFMExtras', () => {
    const got = renderMarkdown('~~gone~~\n\n| col |\n|-----|\n| val |\n\n- [x] done\n- [ ] todo\n');
    for (const want of ['<del>gone</del>', '<table>', '<th>col</th>', '<td>val</td>', 'type="checkbox"']) {
      expect(got, want).toContain(want);
    }
  });

  it('TestViewMarkdownDefaultIsRendered', async () => {
    const st = rig();
    seedPaste(st, { id: 'mdfile01', kind: 'text', filename: 'doc.md', language: 'md', contentType: 'text/markdown' }, '# Hello\n\nworld');
    let body = await viewPage('mdfile01');
    expect(body).toContain('class="markdown-body"');
    expect(body).not.toContain('<pre class="code');
    expect(body).toContain('href="/mdfile01?render=raw"');

    body = await viewPage('mdfile01', '?render=raw');
    expect(body).toContain('<pre class="code');
    expect(body).not.toContain('class="markdown-body"');
  });

  it('link previews: title and Open Graph tags are in the server-rendered head (paste#22)', async () => {
    const st = rig();
    seedPaste(st, { id: 'ogpaste1', kind: 'text', filename: 'page.md', language: 'md', contentType: 'text/markdown' }, '# Pistol pose\n\nWhich part looks wrong?');
    const data = {
      ...(await layoutLoad(ev('/ogpaste1', ALICE_U1, { params: { id: 'ogpaste1' } }))),
      ...(await viewLoad(ev('/ogpaste1', ALICE_U1, { params: { id: 'ogpaste1' } }))),
    } as unknown as ComponentProps<typeof ViewPage>['data'];
    const head = render(ViewPage, { props: { data } }).head;
    expect(head).toContain('<title>Pistol pose · paste</title>');
    expect(head).toContain('property="og:title" content="Pistol pose · paste"');
    expect(head).toContain('property="og:description" content="Which part looks wrong?"');
    expect(head).toContain('property="og:url" content="http://test.local/ogpaste1"');
    expect(head).toContain('property="og:site_name" content="paste"');
  });

  it('TestViewMarkdownRendered', async () => {
    const st = rig();
    seedPaste(st, { id: 'mdfile02', kind: 'text', filename: 'doc.md', language: 'md' }, '# Hello\n\n*world*');
    const body = await viewPage('mdfile02');
    expect(body).toContain('class="markdown-body"');
    expect(body).toContain('>Hello');
    expect(body).toContain('<em>world</em>');
    expect(body).toContain('href="/mdfile02?render=raw"');
  });

  it('TestViewNonMarkdownNoToggle', async () => {
    const st = rig();
    seedPaste(st, { id: 'txtfile01', kind: 'text', filename: 'notes.txt', language: 'go' }, 'package main');
    let body = await viewPage('txtfile01');
    expect(body).toContain('<pre class="code');
    expect(body).not.toContain('class="markdown-body"');
    expect(body).not.toContain('?render=raw');
    // A render query on a non-markdown paste must not force rendering.
    body = await viewPage('txtfile01', '?render=html');
    expect(body).toContain('<pre class="code');
    expect(body).not.toContain('class="markdown-body"');
  });

  it('TestViewRenderedSanitizesScript', async () => {
    const st = rig();
    seedPaste(st, { id: 'mdxss001', kind: 'text', filename: 'evil.md', language: 'md' }, "Hi\n\n<script>alert('xss')</script>\n");
    const body = await viewPage('mdxss001');
    const start = body.indexOf('<div class="markdown-body">');
    expect(start, 'expected a .markdown-body block').toBeGreaterThanOrEqual(0);
    const end = body.indexOf('</article>', start);
    expect(end).toBeGreaterThan(start);
    const rendered = body.slice(start, end).toLowerCase();
    expect(rendered).not.toContain('<script');
    expect(rendered).not.toContain("alert('xss')");
  });
});

// ── rail_toggle_test.go ─────────────────────────────────────────────────

describe('rail_toggle_test.go', () => {
  it('TestRailToggleFollowsRenderDefault', async () => {
    const st = rig();
    seedPaste(st, { id: 'mdrail01', kind: 'text', filename: 'doc.md', language: 'md', contentType: 'text/markdown' }, '# Hello\n\nworld');
    let body = await viewPage('mdrail01');
    expect(body).not.toContain('?render=html');
    expect(body).toContain('View source');
    expect(body).toContain('href="/mdrail01?render=raw"');

    body = await viewPage('mdrail01', '?render=raw');
    expect(body).not.toContain('?render=html');
    expect(body).toContain('Render as HTML');
    expect(body).toContain('href="/mdrail01"');
  });
});

// ── keyboard_access_test.go ─────────────────────────────────────────────

async function renderAnyPage() {
  const st = rig();
  seedPaste(st, { id: 'a11y0001', kind: 'text', filename: 'note.txt', language: 'txt', contentType: 'text/plain' }, 'hello');
  return viewPage('a11y0001');
}

const stylesheet = () => fs.readFileSync(path.join(ROOT, 'public/static/app.css'), 'utf8');

describe('keyboard_access_test.go', () => {
  it('TestPageOffersASkipLinkToItsMainLandmark', async () => {
    const body = await renderAnyPage();
    expect(body, 'no <main id="main-content"> — not the base template').toContain('<main id="main-content"');
    expect(body).toContain('<a class="skip-link" href="#main-content">');
    const skip = body.indexOf('class="skip-link"');
    const main = body.indexOf('id="main-content"');
    expect(skip >= 0 && main >= 0 && skip < main, `skip link must precede its target: skip=${skip} main=${main}`).toBe(true);
  });

  it('TestEveryInputThatKillsItsOutlineRestoresAFocusRing', () => {
    const css = stylesheet();
    expect(css).toContain('--color-accent');
    for (const sel of [
      '.mine-filter-input:focus-visible',
      '.slug-field .auto:focus-visible',
      '.editor-head .title:focus-visible',
      '.editor-textarea:focus-visible',
    ]) expect(css, `no focus ring for ${sel}`).toContain(sel);
    expect(css).toContain(':focus-visible {');
  });

  it('TestStylesheetHonoursReducedMotionAndOffersAnAnnouncedOnlyUtility', () => {
    const css = stylesheet();
    expect(css).toContain('--color-accent');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('.sr-only {');
  });
});

// ── public_host_test.go ─────────────────────────────────────────────────

const DEAD_HOST = 'paste-old.example';
const RIG_HOST = 'test.local';
const samplePaste: Partial<Paste> & { id: string } = { id: 'host0001', kind: 'text', filename: 'note.txt', language: 'txt', contentType: 'text/plain' };

describe('public_host_test.go', () => {
  it('TestEveryPageThatShowsTheHostShowsTheConfiguredOne', async () => {
    const st = rig();
    seedPaste(st, { ...samplePaste, visibility: 'public', ownerId: 'u1', ownerName: 'alice' }, 'hello');
    st.upsertUser({ id: 'u1', username: 'alice' });
    st.createToken('abcdef1234567890', 'u1', 'agent');
    const admin = { ...ALICE_U1, isAdmin: true };

    const cases: [string, () => Promise<string>, string][] = [
      ['index (routed)', () => page(IndexPage, '/', ALICE_U1), RIG_HOST + '/'],
      ['auth_login', () => page(LoginPage, '/auth/login?redirect=/', ALICE_U1, loginLoad), 'https://' + RIG_HOST + '/api/pastes'],
      ['moderate', () => page(ModeratePage, '/moderate', admin, moderateLoad), RIG_HOST + '/host0001'],
      ['agent_detail', () => page(AgentPage, '/agents/agent-abcdef', ALICE_U1, agentLoad, { name: 'agent-abcdef' }), RIG_HOST + '/host0001'],
    ];
    for (const [name, body, wants] of cases) {
      const b = await body();
      expect(b.length, `${name}: rendered only ${b.length} bytes`).toBeGreaterThan(200);
      expect(b, `${name}: does not show the configured host`).toContain(wants);
      expect(b, `${name}: still renders the dead host`).not.toContain(DEAD_HOST);
    }
  });

  it('TestNoTemplateHardcodesTheDeadHost', () => {
    // The Svelte sources are the templates now.
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.svelte')) files.push(p);
      }
    };
    walk(path.join(ROOT, 'src'));
    expect(files.length, 'the sweep did not run').toBeGreaterThanOrEqual(5);
    for (const f of files) expect(fs.readFileSync(f, 'utf8'), `${f} hardcodes ${DEAD_HOST}`).not.toContain(DEAD_HOST);
  });
});

// ── self_hosted_fonts_test.go ───────────────────────────────────────────

const THIRD_PARTY = ['fonts.googleapis.com', 'fonts.gstatic.com'];
const readStatic = (name: string) => fs.readFileSync(path.join(ROOT, 'public/static', name), 'utf8');

describe('self_hosted_fonts_test.go', () => {
  it('TestNoRenderedPageReachesAThirdPartyOrigin', async () => {
    // <head> comes from +layout.svelte; render it around a real page body.
    const body = await renderAnyPage();
    const out = render(Layout, { props: { children: createRawSnippet(() => ({ render: () => '<div></div>' })) } });
    const doc = `<head>${out.head}</head>${body}`;
    expect(out.head).toContain('href="/static/fonts.css"');
    for (const origin of THIRD_PARTY) expect(doc, `rendered page still reaches ${origin}`).not.toContain(origin);
  });

  it('TestTheFontStylesheetPointsOnlyAtThisOrigin', () => {
    const css = readStatic('fonts.css');
    expect(css).toContain('@font-face');
    expect(css).toContain('/static/fonts/');
    for (const origin of THIRD_PARTY) expect(css).not.toContain('url(https://' + origin);
    expect(css.includes('url(https://') || css.includes('url(//')).toBe(false);
  });

  it('TestEveryVendoredAssetIsEmbeddedAndServed', () => {
    // SvelteKit serves public/ (files.assets in the sveltekit() plugin, vite.config.ts), so "embedded"
    // means "present under public/static".
    const records = fs
      .readFileSync(path.join(ROOT, 'public/static/CHECKSUMS'), 'utf8')
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .filter((f) => f.length === 2)
      .map((f) => f[1]);
    expect(records.length, 'CHECKSUMS listed too few files').toBeGreaterThanOrEqual(15);
    let fontFiles = 0;
    for (const name of records) {
      expect(fs.existsSync(path.join(ROOT, 'public/static', name)), `${name} is in CHECKSUMS but not served`).toBe(true);
      if (name.endsWith('.woff2')) fontFiles++;
    }
    expect(fontFiles).toBeGreaterThan(0);
  });

  it('TestAFontIsServedOverHTTPWithItsBytesIntact', () => {
    // No HTTP server here: assert the bytes the static handler would send.
    // The content type comes from sirv's mime table (font/woff2 for .woff2).
    const b = fs.readFileSync(path.join(ROOT, 'public/static/fonts/jetbrains-mono-latin.woff2'));
    expect(b.length).toBeGreaterThan(1000);
    expect(b.subarray(0, 4).toString('latin1')).toBe('wOF2');
  });

  it('TestTheStaticRouteIsStillMounted', () => {
    const cfg = fs.readFileSync(path.join(ROOT, 'vite.config.ts'), 'utf8');
    expect(cfg).toContain("assets: 'public'");
    expect(fs.existsSync(path.join(ROOT, 'public/static/app.css'))).toBe(true);
  });
});

// ── web.go handler semantics without a Go test (regression guards) ──────

async function thrown(fn: () => unknown): Promise<unknown> {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  throw new Error('expected a throw');
}

describe('web.go handlers', () => {
  it('private pastes 404 for non-owners, expired pastes 410', async () => {
    const st = rig();
    seedPaste(st, { id: 'priv0001', kind: 'text', visibility: 'private', ownerId: 'u2' }, 'secret');
    let e = await thrown(() => viewLoad(ev('/priv0001', ALICE_U1, { params: { id: 'priv0001' } })));
    expect(isHttpError(e) && e.status === 404 && e.body.message).toBe('Paste not found, deleted, or expired.');
    seedPaste(st, { id: 'old00001', kind: 'text', visibility: 'public', expiresAt: new Date(Date.now() - 1000) }, 'x');
    e = await thrown(() => viewLoad(ev('/old00001', ALICE_U1, { params: { id: 'old00001' } })));
    expect(isHttpError(e) && e.status === 410 && e.body.message).toBe('This paste has expired.');
  });

  it('edit is owner-only and the no-JS POST applies the form', async () => {
    const st = rig();
    seedPaste(st, { id: 'edit0001', kind: 'text', filename: 'a.md', language: 'md', ownerId: 'u1', ownerName: 'alice' }, 'old');
    const body = await page(EditPage, '/edit0001/edit', ALICE_U1, editLoad, { id: 'edit0001' });
    expect(body).toContain('data-mode="edit"');
    expect(body).toContain('data-edit-target="/api/pastes/edit0001"');
    expect(body).toContain('>old</textarea>');

    const bob = { ...ALICE_U1, userId: 'u2', username: 'bob' };
    const e = await thrown(() => editLoad(ev('/edit0001/edit', bob, { params: { id: 'edit0001' } })));
    expect(isHttpError(e) && e.status).toBe(404);

    const form = new URLSearchParams({ content: 'new body', filename: 'b.md', visibility: 'public', language: 'md', expires_in: 'permanent' });
    const request = new Request('http://test.local/edit0001/edit', { method: 'POST', body: form, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    const r = await thrown(() => editActions.default(ev('/edit0001/edit', ALICE_U1, { params: { id: 'edit0001' }, request })));
    expect(isRedirect(r) && r.status === 302 && r.location).toBe('/edit0001');
    const p = st.getPaste('edit0001');
    expect([p.filename, p.visibility, p.expiresAt]).toEqual(['b.md', 'public', null]);
    const f = st.openBlob('edit0001');
    expect(f.readAll().toString()).toBe('new body');
    f.close();

    const r2 = await thrown(() => editActions.default(ev('/edit0001/edit', bob, { params: { id: 'edit0001' }, request: new Request('http://test.local/x', { method: 'POST', body: form }) })));
    expect(isHttpError(r2) && r2.status === 403 && r2.body.message).toBe('Not your paste.');
  });

  it('the no-JS edit POST of a video paste keeps its bytes, and refuses text for it', async () => {
    const st = rig();
    seedPaste(st, { id: 'vid00001', kind: 'video', filename: 'clip.mp4', contentType: 'video/mp4', ownerId: 'u1', ownerName: 'alice' }, 'MP4BYTES');
    const post = (fields: Record<string, string>) => thrown(() => editActions.default(ev('/vid00001/edit', ALICE_U1, { params: { id: 'vid00001' }, request: new Request('http://test.local/vid00001/edit', { method: 'POST', body: new URLSearchParams(fields), headers: { 'content-type': 'application/x-www-form-urlencoded' } }) })));
    // The form always sends its textarea, empty for a video paste.
    const r = await post({ content: '', filename: 'clip.mp4', visibility: 'public', expires_in: '1d' });
    expect(isRedirect(r) && r.location).toBe('/vid00001');
    expect(st.getPaste('vid00001').visibility).toBe('public');
    const f = st.openBlob('vid00001');
    expect(f.readAll().toString()).toBe('MP4BYTES');
    f.close();
    const e = await post({ content: 'typed text', visibility: 'private' });
    expect(isHttpError(e) && e.status).toBe(400);
    expect(st.getPaste('vid00001').visibility).toBe('public');
  });

  it('delete redirects to /mine and refuses non-owners', async () => {
    const st = rig();
    seedPaste(st, { id: 'del00001', kind: 'text', ownerId: 'u2' }, 'x');
    let e = await thrown(() => deleteActions.default(ev('/del00001/delete', ALICE_U1, { params: { id: 'del00001' } })));
    expect(isHttpError(e) && e.status === 403 && e.body.message).toBe('not your paste');
    seedPaste(st, { id: 'del00002', kind: 'text', ownerId: 'u1' }, 'x');
    e = await thrown(() => deleteActions.default(ev('/del00002/delete', ALICE_U1, { params: { id: 'del00002' } })));
    expect(isRedirect(e) && e.location).toBe('/mine');
    expect(() => st.getPaste('del00002')).toThrow();
  });

  it('account token creation renders the original dialog from form data without a redirect', async () => {
    const st = rig();
    st.upsertUser({ id: 'u1', username: 'alice' });
    const request = new Request('http://test.local/account?/createToken', { method: 'POST', body: new URLSearchParams({ name: ' cli ', expires_in: 'never', scopes: 'read' }) });
    let headers: Record<string, string> = {};
    const result = await tokenActions.createToken(ev('/account?/createToken', ALICE_U1, { request, setHeaders: (h: Record<string, string>) => { headers = h; } })) as { token: string };
    expect(headers).toEqual({ 'cache-control': 'no-store' });
    const data = {
      ...await layoutLoad(ev('/account', ALICE_U1)),
      ...await accountLoad(ev('/account', ALICE_U1)),
    } as Parameters<typeof AccountPage>[1]['data'];
    const rendered = render(AccountPage, { props: { data, form: result } });
    const receipt = rendered.body;
    expect(receipt).toContain('id="dlg-token-reveal"');
    expect(receipt).toContain('One-shot');
    expect(receipt).toContain('class="dialog-banner warn"');
    expect(receipt).toContain('data-copy-from="#reveal-key-value"');
    expect(receipt).toContain('Copy');
    expect(rendered.head).toContain('content="no-referrer"');
    expect(receipt).toContain(result.token);
    expect(receipt).toContain('action="/account?/createToken"');
    expect(receipt).not.toContain('name="expires_at"');
    expect(receipt).toContain('90 days (default)');
    expect(receipt).toContain('30 days');
    expect(receipt).toContain('1 year');
    expect(result.token).toMatch(/^[A-Za-z0-9_-]{40}$/);
    expect(st.listTokens('u1')[0]).toMatchObject({ name: 'cli', token: '', expiresAt: null, scopes: ['read'] });
    const body = await page(AccountPage, '/account', ALICE_U1, accountLoad);
    expect(body).not.toContain(result.token);
    expect(body).not.toContain('id="dlg-token-reveal"');
    expect(body).toContain('Never expires');
    const old = await thrown(() => oldTokenPost(ev('/account/tokens', ALICE_U1)));
    expect(isRedirect(old) && old.status === 307 && old.location).toBe('/account?/createToken');
    expect(st.listTokens('u1')).toHaveLength(1);
  });

  it.each(['default', 'never', '1y'])('form rejects expiry escalation through %s for a bearer parent', async choice => {
    const a = newTestApp();
    a.store.upsertUser({ id: 'u1', username: 'alice' });
    const parent = newToken();
    createAPIToken(a.store, 'u1', 'parent', parent, { expiresAt: new Date(Date.now() + 60 * 86400000), scopes: ['read', 'write'] });
    const mw = new Middleware({ sessions: a.sessions, store: a.store, oauthEnabled: true, resourceMetadataUrl: '' });
    const request = new Request('http://test.local/account?/createToken', { method: 'POST', headers: { authorization: 'Bearer ' + parent }, body: new URLSearchParams({ name: 'child', expires_in: choice }) });
    const id = await mw.identityFromRequest(request);
    const rejected = await thrown(() => tokenActions.createToken(ev('/account?/createToken', id, { request })));
    expect(isHttpError(rejected) && rejected.status).toBe(400);
    expect(isHttpError(rejected) && rejected.body.message).toContain('parent token expiry');
    expect(a.store.listTokens('u1')).toHaveLength(1);
    const shorterRequest = new Request('http://test.local/account?/createToken', { method: 'POST', headers: { authorization: 'Bearer ' + parent }, body: new URLSearchParams({ name: 'shorter', expires_in: '30d' }) });
    const result = await tokenActions.createToken(ev('/account?/createToken', id, { request: shorterRequest })) as { token: string };
    expect(result.token).toMatch(/^[A-Za-z0-9_-]{40}$/);
    const child = a.store.listTokens('u1').find(t => t.name === 'shorter')!;
    expect(child.expiresAt!.getTime()).toBeLessThan(id.tokenExpiresAt!.getTime());
  });

  it.each(['default', '30d', '1y', 'never'])('sessions can mint the %s form expiry choice', async choice => {
    const a = newTestApp({ tokenExpiryDays: 7 });
    a.store.upsertUser({ id: 'u1', username: 'alice' });
    const start = Date.now();
    const request = new Request('http://test.local/account?/createToken', { method: 'POST', body: new URLSearchParams({ name: 'child', expires_in: choice }) });
    const result = await tokenActions.createToken(ev('/account?/createToken', { ...ALICE_U1, source: 'session' }, { request })) as { token: string };
    expect(result.token).toMatch(/^[A-Za-z0-9_-]{40}$/);
    const child = a.store.listTokens('u1')[0];
    if (choice === 'never') expect(child.expiresAt).toBeNull();
    else {
      const days = choice === 'default' ? 7 : choice === '30d' ? 30 : 365;
      expect(child.expiresAt!.getTime()).toBeGreaterThanOrEqual(start + days * 86400000 - 1000);
      expect(child.expiresAt!.getTime()).toBeLessThanOrEqual(Date.now() + days * 86400000);
    }
    const html = await page(AccountPage, '/account', ALICE_U1, accountLoad);
    expect(html).toContain('7 days (default)');
  });

  it('moderate is a 404 for non-admins', async () => {
    rig();
    const e = await thrown(() => moderateLoad(ev('/moderate', ALICE_U1)));
    expect(isHttpError(e) && e.status === 404 && e.body.message).toBe('Page not found.');
  });

  it('/search returns 404 and topbar has no search form (paste#40)', async () => {
    rig();
    const e = await thrown(() => searchLoad(ev('/search?q=foo', ALICE_U1)));
    expect(isHttpError(e) && e.status === 404 && e.body.message).toBe('Not found');
    const html = await page(MinePage, '/mine', ALICE_U1, mineLoad);
    expect(html).not.toContain('action="/search"');
    expect(html).toContain('class="info-tip-btn"');
  });

  it('/mine filters owner pastes by filename, ID, and kind without reading body (paste#40)', async () => {
    const st = rig();
    seedPaste(
      st,
      { id: 'mine0001', kind: 'text', filename: 'alpha.ts', ownerId: 'u1', ownerName: 'alice' },
      'secretbody',
    );
    seedPaste(st, { id: 'mine0002', kind: 'image', filename: 'shot.png', ownerId: 'u1', ownerName: 'alice' }, 'PNG');
    seedPaste(st, { id: 'bob00001', kind: 'text', filename: 'alpha.ts', ownerId: 'u2', ownerName: 'bob' }, 'other');

    const byName = await page(MinePage, '/mine?q=alpha', ALICE_U1, mineLoad);
    expect(byName).toContain('mine0001');
    expect(byName).not.toContain('mine0002');
    expect(byName).not.toContain('bob00001');

    const byBody = await page(MinePage, '/mine?q=secretbody', ALICE_U1, mineLoad);
    expect(byBody).not.toContain('mine0001');

    const byKind = await page(MinePage, '/mine?kind=image', ALICE_U1, mineLoad);
    expect(byKind).toContain('mine0002');
    expect(byKind).not.toContain('mine0001');
  });
});
