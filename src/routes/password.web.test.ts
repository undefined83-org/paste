// paste#13 in the web UI: the view load's password card, the unlock form
// action and its cookie, the card page itself (no metadata), the owner's
// view, the list badges, the gate entry and the card's response headers.
import { describe, expect, it, vi } from 'vitest';
import type { Component, ComponentProps } from 'svelte';
import { render } from 'svelte/server';
import { isHttpError, isRedirect, type HttpError } from '@sveltejs/kit';
import { ALICE_U1, newTestApp } from '../../test/helpers';
import { anonymous, type Identity } from '#lib/server/auth/identity.ts';
import { app } from '#lib/server/app.ts';
import { hashPassword, issueUnlock, unlockCookieName } from '#lib/server/password.ts';
import { matchRoute } from '#lib/server/gate.ts';
import { passwordCardHeaders } from '#lib/server/pipeline.ts';
import type { Paste } from '#lib/server/storage/index.ts';

// +error.svelte reads $app/state; give it a page the test controls.
const state = vi.hoisted(() => ({ page: { status: 401, error: null as unknown, data: {} as Record<string, unknown>, route: { id: '/[id=pasteid]' } } }));
vi.mock('$app/state', () => ({ page: state.page }));

import { load as layoutLoad } from './+layout.server';
import ErrorPage from './+error.svelte';
import { load as viewLoad } from './[id=pasteid]/+page.server';
import ViewPage from './[id=pasteid]/+page.svelte';
import { actions as unlockActions, load as unlockLoad } from './[id=pasteid]/unlock/+page.server';
import { load as mineLoad } from './mine/+page.server';
import MinePage from './mine/+page.svelte';
import { load as publicLoad } from './pastes/+page.server';
import PublicPage from './pastes/+page.svelte';
import { load as searchLoad } from './search/+page.server';

const TITLE = 'quarterly-secrets.md';
const PW = 'correct horse battery';
const BOB: Identity = { ...ALICE_U1, userId: 'u-bob', username: 'bob' };
const ADMIN: Identity = { ...ALICE_U1, userId: 'local:admin', username: 'admin', isAdmin: true };


async function seed(id: string, over: Partial<Paste> = {}, password: string | null = PW) {
  const st = newTestApp().store;
  const body = '# Launch codes\n\npineapple\n';
  const w = st.putBlob(id, body);
  st.createPaste({
    id, kind: 'text', filename: TITLE, language: 'md', contentType: 'text/plain; charset=utf-8', visibility: 'unlisted',
    ownerId: 'u1', ownerName: 'alice', size: body.length, blobRef: w.ref,
    passwordHash: password ? await hashPassword(password) : '', passwordGenerated: false, ...over,
  });
  return st;
}

type ThrownResult = HttpError & { location?: string };

function ev<T>(pathAndQuery: string, identity: Identity, extra: Record<string, unknown> = {}): T {
  const url = new URL('http://test.local' + pathAndQuery);
  return { url, locals: { identity }, params: {}, request: new Request(url), getClientAddress: () => '198.51.100.7', ...extra } as unknown as T;
}

async function thrown(fn: () => unknown): Promise<ThrownResult> {
  try {
    await fn();
  } catch (e) {
    return e as ThrownResult;
  }
  throw new Error('expected a throw');
}

const cookieFor = (id: string) => `${unlockCookieName(id)}=${issueUnlock(app().sessions.secret, app().store.getPaste(id))}`;

function cookieJar() {
  const set: { name: string; value: string; opts: Record<string, unknown> }[] = [];
  return { set, cookies: { set: (name: string, value: string, opts: Record<string, unknown>) => set.push({ name, value, opts }), get: () => undefined } };
}

/** Render the card the way SvelteKit would for this HttpError. */
async function renderCard(e: HttpError, identity: Identity = anonymous()) {
  const layout = (await layoutLoad(ev('/', identity))) as Record<string, unknown>;
  state.page.status = e.status;
  state.page.error = e.body;
  state.page.data = layout;
  const r = render(ErrorPage, {});
  return r.head + r.body;
}

describe('view page', () => {
  it('shows the password card (401) to a visitor, carrying only the id', async () => {
    await seed('lock0001');
    for (const identity of [anonymous(), BOB]) {
      const e = await thrown(() => viewLoad(ev('/lock0001', identity, { params: { id: 'lock0001' } })));
      expect(isHttpError(e) && e.status).toBe(401);
      expect(e.body).toEqual({ status: 401, message: 'Password required', locked: { id: 'lock0001', shortHost: 'test.local' } });
    }
  });

  it('the card page names nothing about the paste', async () => {
    await seed('lock0001');
    const locals = { identity: anonymous() } as App.Locals;
    const e = await thrown(() => viewLoad(ev('/lock0001', anonymous(), { params: { id: 'lock0001' }, locals })));
    expect(locals.passwordCard).toEqual({});
    const html = await renderCard(e);
    expect(html).toContain('class="pw-gate-card"');
    expect(html).toContain('This paste needs a password.');
    expect(html).toContain('action="/lock0001/unlock"');
    expect(html).toContain('<code>test.local/lock0001</code>');
    expect(html).toContain('name="password"');
    expect(html).toContain('Stays unlocked in this browser for 7 days.');
    expect(html).toMatch(/<meta name="robots" content="noindex"\/?>/);
    for (const leak of [TITLE, 'quarterly', 'pineapple', 'alice', 'Launch', 'md', 'unlisted', 'text/plain']) {
      expect(html.replaceAll('class="', ''), leak).not.toMatch(new RegExp(`\\b${leak}\\b`));
    }
    expect(html).not.toContain('pw-error');
  });

  it('opens with the unlock cookie, for the owner and for admins', async () => {
    await seed('lock0001');
    const request = new Request('http://test.local/lock0001', { headers: { cookie: cookieFor('lock0001') } });
    const d1 = (await viewLoad(ev('/lock0001', anonymous(), { params: { id: 'lock0001' }, request })))!;
    expect(d1.paste.filename).toBe(TITLE);
    expect(d1.rendered).toContain('pineapple');
    for (const who of [ALICE_U1, ADMIN]) {
      const d = (await viewLoad(ev('/lock0001', who, { params: { id: 'lock0001' } })))!;
      expect(d.paste.filename).toBe(TITLE);
    }
    // A cookie for another paste does not.
    await seedMore('lock0002');
    const other = new Request('http://test.local/lock0001', { headers: { cookie: `${unlockCookieName('lock0001')}=${cookieFor('lock0002').split('=')[1]}` } });
    expect((await thrown(() => viewLoad(ev('/lock0001', anonymous(), { params: { id: 'lock0001' }, request: other })))).status).toBe(401);
  });

  it('unknown ids and inaccessible private pastes keep the plain 404, never the card', async () => {
    await seed('priv0001', { visibility: 'private' });
    const unknown = await thrown(() => viewLoad(ev('/zzzzzzzz', BOB, { params: { id: 'zzzzzzzz' } })));
    const priv = await thrown(() => viewLoad(ev('/priv0001', BOB, { params: { id: 'priv0001' } })));
    expect(unknown.status).toBe(404);
    expect(priv.status).toBe(404);
    expect(priv.body).toEqual(unknown.body);
    expect(priv.body.locked).toBeUndefined();
    expect(await renderCard(priv, BOB)).toBe(await renderCard(unknown, BOB));
  });

  it('a paste without a password renders as before', async () => {
    await seed('open0001', {}, null);
    const d = (await viewLoad(ev('/open0001', anonymous(), { params: { id: 'open0001' } })))!;
    expect(d.protected).toBe(false);
    expect(d.paste.filename).toBe(TITLE);
  });

  it("shows the owner the key marker and the Password menu; visitors who unlocked see the key, not the menu", async () => {
    await seed('lock0001');
    const page = async (identity: Identity, request?: Request) => {
      const extra = { params: { id: 'lock0001' }, ...(request ? { request } : {}) };
      const data = {
        ...(await layoutLoad(ev('/lock0001', identity, extra))),
        ...(await viewLoad(ev('/lock0001', identity, extra))),
      } as unknown as ComponentProps<typeof ViewPage>['data'];
      return render(ViewPage, { props: { data } }).body;
    };
    const owner = await page(ALICE_U1);
    expect(owner).toContain('class="pw-marker"');
    expect(owner).toMatch(/class="btn ghost pw-on"[^>]*>[\s\S]*?Password/);
    expect(owner).toContain('id="dlg-passphrase"');
    const visitor = await page(anonymous(), new Request('http://test.local/lock0001', { headers: { cookie: cookieFor('lock0001') } }));
    expect(visitor).toContain('pineapple');
    // The key marker is for everyone who can see the page (paste#13: "a lock marker on the
    // page"); whether it is a generated passphrase is the owner's to know.
    expect(visitor).toContain('class="pw-marker"');
    expect(visitor).not.toContain('Passphrase');
    expect(visitor).not.toContain('pw-pop-anchor');
  });
});

async function seedMore(id: string) {
  const st = app().store;
  const w = st.putBlob(id, 'other');
  st.createPaste({ id, kind: 'text', visibility: 'unlisted', ownerId: 'u1', size: 5, blobRef: w.ref, passwordHash: await hashPassword('other'), passwordGenerated: false });
}

describe('unlock action', () => {
  const post = (id: string, password: string, identity: Identity = anonymous(), jar = cookieJar(), locals: Record<string, unknown> = { identity }) => {
    const request = new Request(`http://test.local/${id}/unlock`, {
      method: 'POST',
      body: new URLSearchParams({ password }),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    return thrown(() => unlockActions.default(ev(`/${id}/unlock`, identity, { params: { id }, request, cookies: jar.cookies, locals })));
  };

  it('the right password sets the per-paste cookie and redirects to the paste (password not in the URL)', async () => {
    await seed('lock0001');
    const jar = cookieJar();
    const r = await post('lock0001', PW, anonymous(), jar);
    expect(isRedirect(r) && r.status === 303 && r.location).toBe('/lock0001');
    expect(jar.set).toHaveLength(1);
    const c = jar.set[0];
    expect(c.name).toBe('paste_unlock_lock0001');
    expect(c.value).not.toContain(PW);
    expect(c.opts).toMatchObject({ path: '/lock0001', maxAge: 7 * 24 * 3600, httpOnly: true, sameSite: 'lax', secure: false });
    // That cookie opens the view.
    const request = new Request('http://test.local/lock0001', { headers: { cookie: `${c.name}=${c.value}` } });
    const d = (await viewLoad(ev('/lock0001', anonymous(), { params: { id: 'lock0001' }, request })))!;
    expect(d.paste.filename).toBe(TITLE);
  });

  it('Secure on an https PUBLIC_URL', async () => {
    newTestApp({ publicUrl: 'https://paste.example' });
    const st = app().store;
    const w = st.putBlob('lock0003', 'x');
    st.createPaste({ id: 'lock0003', kind: 'text', ownerId: 'u1', size: 1, blobRef: w.ref, passwordHash: await hashPassword(PW), passwordGenerated: false });
    const jar = cookieJar();
    await post('lock0003', PW, anonymous(), jar);
    expect(jar.set[0].opts.secure).toBe(true);
  });

  it('a wrong password re-renders the card with an error and sets nothing', async () => {
    await seed('lock0001');
    const jar = cookieJar();
    const e = await post('lock0001', 'nope', anonymous(), jar);
    expect(isHttpError(e) && e.status).toBe(401);
    expect(e.body).toEqual({ status: 401, message: 'Password required', locked: { id: 'lock0001', shortHost: 'test.local', wrong: true } });
    expect(jar.set).toHaveLength(0);
    const html = await renderCard(e);
    expect(html).toContain('class="pw-field invalid"');
    expect(html).toContain('That password is not right.');
    expect(html).not.toContain('nope'); // never echoed
  });

  it('after 10 wrong passwords: 429, Retry-After, and the right one is not checked', async () => {
    await seed('lock0001');
    for (let i = 0; i < 10; i++) expect((await post('lock0001', 'wrong' + i)).status).toBe(401);
    const locals: Record<string, unknown> = { identity: anonymous() };
    const jar = cookieJar();
    const e = await post('lock0001', PW, anonymous(), jar, locals);
    expect(e.status).toBe(429);
    expect(e.body.locked?.retryAfter).toBeGreaterThan(800);
    expect(locals.passwordCard).toEqual({ retryAfter: e.body.locked?.retryAfter });
    expect(jar.set).toHaveLength(0);
    expect(await renderCard(e)).toContain('Too many wrong passwords. Try again in 15 minutes.');
    // The paste's count is shared by every client address (paste#68): another one waits too.
    const other = await thrown(() => unlockActions.default(ev('/lock0001/unlock', anonymous(), {
      params: { id: 'lock0001' }, cookies: cookieJar().cookies, locals: { identity: anonymous() }, getClientAddress: () => '203.0.113.9',
      request: new Request('http://test.local/lock0001/unlock', { method: 'POST', body: new URLSearchParams({ password: PW }) }),
    })));
    expect(isHttpError(other) && other.status).toBe(429);
  }, 20_000);

  it('unknown and private ids answer like the view; owners and open pastes just redirect', async () => {
    await seed('priv0001', { visibility: 'private' });
    expect((await post('zzzzzzzz', PW)).status).toBe(404);
    expect((await post('priv0001', PW, BOB)).status).toBe(404);
    const owner = await post('priv0001', 'anything', ALICE_U1);
    expect(isRedirect(owner) && owner.location).toBe('/priv0001');
    await seedMore('lock0002');
    const blank = await post('lock0002', '   ');
    expect(blank.status).toBe(401);
    expect(blank.body.locked?.wrong).toBeUndefined();
  });

  it('GET /{id}/unlock redirects to the paste', async () => {
    const r = await thrown(() => unlockLoad(ev('/lock0001/unlock', anonymous(), { params: { id: 'lock0001' } })));
    expect(isRedirect(r) && r.location).toBe('/lock0001');
  });
});

const BADGE = /<span class="tag pw-tag" title="Public, password protected">public(<!--[^>]*-->)?\s*<svg[^>]*aria-hidden="true"><circle cx="5" cy="11"/;

describe('lists carry the key marker in the visibility badge', () => {
  it('My pastes, /mine filter and public list carry the badge; /search is 404', async () => {
    await seed('lock0001', { visibility: 'public' });
    const render2 = async <P extends Record<string, unknown>>(
      C: Component<P>,
      path: string,
      load: (e: never) => unknown,
      identity: Identity,
    ) => {
      const data = {
        ...(await layoutLoad(ev(path, identity))),
        ...(await (load as (e: unknown) => Promise<Record<string, unknown>>)(ev(path, identity))),
      };
      return render(C as unknown as Component<{ data: unknown }>, { props: { data } }).body;
    };
    const mine = await render2(MinePage, '/mine', mineLoad, ALICE_U1);
    expect(mine).toMatch(BADGE);
    const mineFiltered = await render2(MinePage, '/mine?q=quarterly', mineLoad, ALICE_U1);
    expect(mineFiltered).toMatch(BADGE);
    // Body text never matches even for the owner, and /mine never leaks other users' pastes.
    expect(await render2(MinePage, '/mine?q=pineapple', mineLoad, ALICE_U1)).not.toContain('lock0001');
    expect(await render2(MinePage, '/mine?q=quarterly', mineLoad, BOB)).not.toContain('lock0001');
    const pub = await render2(PublicPage, '/pastes', publicLoad, BOB);
    expect(pub).toMatch(BADGE);
    const searchErr = await thrown(() => searchLoad(ev('/search?q=quarterly', BOB)));
    expect(isHttpError(searchErr) && searchErr.status).toBe(404);
  });
});

describe('plumbing', () => {
  it('the gate routes /{id}/unlock publicly (GET and POST only)', () => {
    expect(matchRoute('POST', '/lock0001/unlock', true)).toEqual({ kind: 'route', gate: 'public', pattern: '/{id:[A-Za-z0-9][A-Za-z0-9-]{2,39}}/unlock' });
    expect(matchRoute('GET', '/lock0001/unlock', true)).toMatchObject({ kind: 'route', gate: 'public' });
    expect(matchRoute('PUT', '/lock0001/unlock', true)).toEqual({ kind: 'method-not-allowed', allow: ['GET', 'POST'] });
    // POST /{id} routes publicly for the burn-after-reading ?/reveal form action (paste#40); PUT stays 405.
    expect(matchRoute('POST', '/lock0001', true)).toMatchObject({ kind: 'route', gate: 'public' });
    expect(matchRoute('PUT', '/lock0001', true).kind).toBe('method-not-allowed');
  });

  it('the card is never cached and says when to retry', () => {
    const res = new Response('x', { status: 429, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    const out = passwordCardHeaders({ locals: { passwordCard: { retryAfter: 42 } } } as Parameters<typeof passwordCardHeaders>[0], res);
    expect(out.status).toBe(429);
    expect(out.headers.get('cache-control')).toBe('no-store');
    expect(out.headers.get('retry-after')).toBe('42');
    const plain = new Response('y');
    expect(passwordCardHeaders({ locals: {} } as Parameters<typeof passwordCardHeaders>[0], plain)).toBe(plain);
  });
});
