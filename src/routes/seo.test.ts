// SEO & privacy indexing contract (paste#77):
// - Unlisted and private pastes emit X-Robots-Tag: noindex, nofollow and <meta name="robots" content="noindex, nofollow">.
// - Public pastes remain indexable (no noindex).
// - /robots.txt and /llms.txt respond 200 to GET and HEAD.
// - /openmode returns 404 when OAuth is enabled and 200 + noindex in open mode.
// - /auth/login emits description, canonical, and Open Graph metadata.
import { makeEvent } from '#lib/server/auth/testutil.ts';
import { GET as callbackGet } from './auth/callback/+server.ts';
import { GET as startGet } from './auth/start/+server.ts';
import type { ComponentProps } from 'svelte';
import { render } from 'svelte/server';
import { isHttpError } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import { newTestApp, ALICE_U1 } from '../../test/helpers';
import { anonymous } from '#lib/server/auth/identity.ts';
import { isReservedSlug } from '#lib/server/id.ts';
import { serveRaw, serveAttachment } from '#lib/server/api/raw.ts';
import { servePage } from '#lib/server/api/live.ts';
import { rendered } from '#lib/server/api/view.ts';
import { GET as robotsGet, HEAD as robotsHead } from './robots.txt/+server';
import { GET as llmsGet, HEAD as llmsHead } from './llms.txt/+server';
import { load as layoutLoad } from './+layout.server';
import { load as viewLoad } from './[id=pasteid]/+page.server';
import ViewPage from './[id=pasteid]/+page.svelte';
import { load as openmodeLoad } from './openmode/+page.server';
import OpenmodePage from './openmode/+page.svelte';
import { load as loginLoad } from './auth/login/+page.server';
import LoginPage from './auth/login/+page.svelte';

type AnyEvent = Record<string, unknown>;

function ev<T>(pathAndQuery: string, identity = anonymous(), extra: AnyEvent = {}): T {
  const url = new URL('http://test.local' + pathAndQuery);
  const method = typeof extra.method === 'string' ? extra.method : 'GET';
  return {
    url,
    locals: { identity },
    params: {},
    request: new Request(url, { method }),
    setHeaders: () => {},
    ...extra,
  } as unknown as T;
}

describe('SEO and privacy indexing (paste#77)', () => {
  it('unlisted and private paste views emit X-Robots-Tag and meta robots noindex, nofollow; public pastes do not', async () => {
    const { store } = newTestApp();
    for (const [id, vis] of [
      ['unlst001', 'unlisted'],
      ['privt001', 'private'],
      ['publc001', 'public'],
    ] as const) {
      const body = `# ${vis} paste\n\nBody text`;
      const w = store.putBlob(id, body);
      store.createPaste({
        id,
        kind: 'text',
        filename: 'doc.md',
        language: 'md',
        contentType: 'text/markdown',
        visibility: vis,
        ownerId: ALICE_U1.userId,
        size: Buffer.byteLength(body),
        blobRef: w.ref,
      });
    }

    for (const [id, wantNoindex] of [
      ['unlst001', true],
      ['privt001', true],
      ['publc001', false],
    ] as const) {
      const hdrs: Record<string, string> = {};
      const setHeaders = (h: Record<string, string>) => Object.assign(hdrs, h);
      const data = {
        ...(await layoutLoad(ev(`/${id}`, ALICE_U1, { params: { id } }))),
        ...(await viewLoad(ev(`/${id}`, ALICE_U1, { params: { id }, setHeaders }))),
      } as unknown as ComponentProps<typeof ViewPage>['data'];
      const { head } = render(ViewPage, { props: { data } });

      if (wantNoindex) {
        expect(hdrs['X-Robots-Tag'], id).toBe('noindex, nofollow');
        expect(head, id).toContain('<meta name="robots" content="noindex, nofollow"');
      } else {
        expect(hdrs['X-Robots-Tag'], id).toBeUndefined();
        expect(head, id).not.toContain('name="robots"');
      }
    }
  });

  it('raw, dl, attachment, live page, and rendered endpoints emit X-Robots-Tag for unlisted pastes only', async () => {
    const { store } = newTestApp();
    const htmlDoc = '<!doctype html><html><body>hi</body></html>';

    for (const [id, vis] of [
      ['unlst002', 'unlisted'],
      ['publc002', 'public'],
    ] as const) {
      const w = store.putBlob(id, '# Heading\n\nBody');
      store.createPaste({
        id,
        kind: 'text',
        filename: 'doc.md',
        language: 'md',
        contentType: 'text/markdown',
        visibility: vis,
        ownerId: ALICE_U1.userId,
        size: Buffer.byteLength('# Heading\n\nBody'),
        blobRef: w.ref,
      });
      store.addAttachment(id, 'pic.png', 'image/png', Buffer.from('pngbytes'));

      const liveId = id + 'l';
      const lw = store.putBlob(liveId, htmlDoc);
      store.createPaste({
        id: liveId,
        kind: 'text',
        filename: 'index.html',
        language: 'html',
        contentType: 'text/html',
        visibility: vis,
        live: true,
        ownerId: ALICE_U1.userId,
        size: Buffer.byteLength(htmlDoc),
        blobRef: lw.ref,
      });
    }

    const want = (vis: 'unlisted' | 'public') => (vis === 'unlisted' ? 'noindex, nofollow' : null);

    for (const [id, vis] of [
      ['unlst002', 'unlisted'],
      ['publc002', 'public'],
    ] as const) {
      const rRaw = await serveRaw(false)(ev(`/${id}/raw`, anonymous(), { params: { id } }));
      expect(rRaw.headers.get('x-robots-tag'), `${vis} raw`).toBe(want(vis));

      const rRawHead = await serveRaw(false)(ev(`/${id}/raw`, anonymous(), { params: { id }, method: 'HEAD' }));
      expect(rRawHead.headers.get('x-robots-tag'), `${vis} raw HEAD`).toBe(want(vis));

      const rDl = await serveRaw(true)(ev(`/${id}/dl`, anonymous(), { params: { id } }));
      expect(rDl.headers.get('x-robots-tag'), `${vis} dl`).toBe(want(vis));

      const rAtt = await serveAttachment(false)(ev(`/${id}/files/pic.png`, anonymous(), { params: { id, name: 'pic.png' } }));
      expect(rAtt.headers.get('x-robots-tag'), `${vis} attachment`).toBe(want(vis));

      const rAttDl = await serveAttachment(true)(ev(`/${id}/files/pic.png/dl`, anonymous(), { params: { id, name: 'pic.png' } }));
      expect(rAttDl.headers.get('x-robots-tag'), `${vis} attachment dl`).toBe(want(vis));

      const rPage = await servePage(ev(`/${id}l/page`, anonymous(), { params: { id: `${id}l` } }));
      expect(rPage.headers.get('x-robots-tag'), `${vis} live page`).toBe(want(vis));

      const rRendered = await rendered(ev(`/api/pastes/${id}/rendered`, anonymous(), { params: { id } }));
      expect(rRendered.headers.get('x-robots-tag'), `${vis} rendered`).toBe(want(vis));
    }
  });

  it('/robots.txt and /llms.txt answer 200 on GET and HEAD, and llms.txt is a reserved slug', async () => {
    newTestApp({ publicUrl: 'https://paste.example' });
    expect(isReservedSlug('llms.txt')).toBe(true);
    expect(isReservedSlug('robots.txt')).toBe(true);

    const rGet = await robotsGet(ev('/robots.txt'));
    expect(rGet.status).toBe(200);
    expect(rGet.headers.get('content-type')).toContain('text/plain');
    const rText = await rGet.text();
    expect(rText).toContain('User-agent: *');
    expect(rText).toContain('Allow: /auth/login');
    expect(rText).toContain('Disallow: /api/');
    expect(rText).toContain('Disallow: /auth/');
    expect(rText).toContain('Disallow: /openmode');

    const rHead = await robotsHead(ev('/robots.txt', anonymous(), { method: 'HEAD' }));
    expect(rHead.status).toBe(200);
    expect(await rHead.text()).toBe('');

    const lGet = await llmsGet(ev('/llms.txt'));
    expect(lGet.status).toBe(200);
    expect(lGet.headers.get('content-type')).toContain('text/plain');
    const lText = await lGet.text();
    expect(lText).toContain('https://paste.example/mcp');
    expect(lText).toContain('https://github.com/undefined83-org/paste#readme');
    expect(lText).toContain('noindex, nofollow');

    const lHead = await llmsHead(ev('/llms.txt', anonymous(), { method: 'HEAD' }));
    expect(lHead.status).toBe(200);
    expect(await lHead.text()).toBe('');
  });

  it('/openmode returns 404 when OAuth is enabled, and 200 with noindex in open mode', async () => {
    newTestApp({ gitlabClientId: 'cid', gitlabClientSecret: 'csec' });
    let err: unknown;
    try {
      await openmodeLoad(ev('/openmode'));
    } catch (e) {
      err = e;
    }
    expect(isHttpError(err, 404)).toBe(true);

    newTestApp();
    const hdrs: Record<string, string> = {};
    const setHeaders = (h: Record<string, string>) => Object.assign(hdrs, h);
    const data = {
      ...(await layoutLoad(ev('/openmode'))),
      ...(await openmodeLoad(ev('/openmode', anonymous(), { setHeaders }))),
    } as unknown as ComponentProps<typeof OpenmodePage>['data'];
    expect(hdrs['X-Robots-Tag']).toBe('noindex, nofollow');
    const { head } = render(OpenmodePage, { props: { data } });
    expect(head).toContain('<meta name="robots" content="noindex, nofollow"');
  });

  it('/auth/login emits description, canonical, and Open Graph metadata', async () => {
    newTestApp({ publicUrl: 'https://paste.example', gitlabClientId: 'cid', gitlabClientSecret: 'csec' });
    const data = {
      ...(await layoutLoad(ev('/auth/login?redirect=%2Fmine'))),
      ...(await loginLoad(ev('/auth/login?redirect=%2Fmine'))),
    } as unknown as ComponentProps<typeof LoginPage>['data'];
    const { head, body } = render(LoginPage, { props: { data } });
    expect(head).toContain('name="description"');
    expect(head).toContain('<link rel="canonical" href="https://paste.example/auth/login"');
    expect(head).toContain('property="og:title" content="Sign in · paste"');
    expect(head).toContain('property="og:url" content="https://paste.example/auth/login"');
    expect(head).toContain('property="og:description"');
    expect(head).toContain('name="twitter:card" content="summary"');
    expect(body).toContain('href="https://github.com/undefined83-org/paste#readme"');
  });

  it.each([true, false])('/auth/login with Zitadel offers GitLab only while it is on (%s)', async (gitlabSignIn) => {
    newTestApp({
      publicUrl: 'https://paste.example', gitlabClientId: 'cid', gitlabClientSecret: 'csec', gitlabSignIn,
      zitadel: { issuer: 'https://zitadel.example.test', clientId: 'c', clientSecret: 's', users: new Map([['1', '34']]), projectId: '', agents: new Map() },
    });
    const data = {
      ...(await layoutLoad(ev('/auth/login?redirect=%2Fmine'))),
      ...(await loginLoad(ev('/auth/login?redirect=%2Fmine'))),
    } as unknown as ComponentProps<typeof LoginPage>['data'];
    const { body } = render(LoginPage, { props: { data } });
    expect(body).toContain('href="/auth/zitadel/start?redirect=%2Fmine"');
    expect(body.includes('GitLab')).toBe(gitlabSignIn);
    expect(body.includes('href="/auth/start')).toBe(gitlabSignIn);

    const start = await Promise.resolve().then(() => startGet(makeEvent(new Request('https://paste.example/auth/start?redirect=%2Fmine')) as never)).catch((e: unknown) => e);
    const location = start instanceof Response ? start.headers.get('location') : (start as { location?: string }).location;
    if (gitlabSignIn) expect(location).toContain('/oauth/authorize');
    else {
      expect(location).toBe('/auth/zitadel/start?redirect=%2Fmine');
      expect(isHttpError(await Promise.resolve().then(() => callbackGet(makeEvent(new Request('https://paste.example/auth/callback?code=c&state=s')) as never)).catch((e: unknown) => e), 404)).toBe(true);
    }
  });
});
