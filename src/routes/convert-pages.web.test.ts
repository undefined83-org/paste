// paste#42 on the pages: the hub, the category pages and the pair pages, rendered on the server
// with the conversion API mocked at fetch (formats from paste#37's registry, synthetic queue).
// The browser half (encodes, the bench's live states) is covered by the screenshot run; here:
// what the server sends, what it refuses, and that the server's line never names a stranger's file.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Component } from 'svelte';
import { render } from 'svelte/server';
import { ALICE_U1, ident, newTestApp } from '../../test/helpers';
import type { Identity } from '#lib/server/auth/identity.ts';
import type { Formats, Queue } from '#lib/client/convert-api.ts';
import { ConvertError, cancelJob, startConvert } from '#lib/client/convert-api.ts';
import { mockApi } from '../../test/api-mock';
import { allPairs, resolveSlug } from '#lib/convert/catalog.ts';
import { targetsFor, type Source } from '#lib/convert/bench.ts';
import { pickPastes, type ConvertData } from '#lib/server/convert-pages.ts';
import { anonymous } from '#lib/server/auth/identity.ts';
import type { Store } from '#lib/server/storage/index.ts';
import { load as layoutLoad } from './+layout.server';
import { load as hubLoad } from './convert/+page.server';
import HubPage from './convert/+page.svelte';
import { load as slugLoad } from './convert/[slug]/+page.server';
import SlugPage from './convert/[slug]/+page.svelte';

const FORMATS: Formats = JSON.parse(fs.readFileSync(path.join(__dirname, '../../test/fixtures/convert-formats.json'), 'utf8'));
const BOB = ident('u2', 'bob');

type Api = { formats?: Formats | null; queue?: Queue };
function mockFetch(api: Api): typeof fetch {
  return mockApi(async (req) => {
    const u = req.url;
    if (u.endsWith('/api/convert/formats')) return api.formats === null ? new Response('down', { status: 502 }) : Response.json(api.formats ?? FORMATS);
    if (u.endsWith('/api/convert/queue')) return Response.json(api.queue ?? { waiting: [], ended: [] });
    return new Response('not found', { status: 404 });
  });
}

type LayoutEvent = Parameters<typeof layoutLoad>[0];
type LayoutData = Exclude<Awaited<ReturnType<typeof layoutLoad>>, void>;

async function page<P extends { data: object }, E, R>(
  component: Component<P>,
  p: string,
  identity: Identity,
  load: (e: E) => R,
  params: Record<string, string>,
  api: Api = {},
): Promise<{ html: string; data: LayoutData & Exclude<Awaited<R>, void> }> {
  const url = new URL('http://test.local' + p);
  const e = { url, locals: { identity }, params, request: new Request(url), fetch: mockFetch(api) };
  const data = {
    ...(await layoutLoad(e as unknown as LayoutEvent)),
    ...(await load(e as unknown as E)),
  } as LayoutData & Exclude<Awaited<R>, void>;
  return { html: render(component, { props: { data } as unknown as P }).body, data };
}
const text = (html: string) => html.replace(/<!--[^>]*-->/g, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');

async function filePaste(st: Store, id: string, owner: string, filename: string, contentType: string, size?: number): Promise<void> {
  const w = await st.writePasteBytes(id, 'file', Buffer.from('synthetic'));
  // `size` overrides the recorded size only (the row's metadata), so a test can stand for a big file.
  st.createPaste({ id, kind: 'file', filename, contentType, size: size ?? w.size, blobRef: w.ref, storage: w.storage, language: '', visibility: 'unlisted', ownerId: owner, ownerName: owner, createdAt: new Date(), updatedAt: null, expiresAt: null, passwordHash: '', passwordGenerated: false });
}

describe('the catalogue from the server’s formats', () => {
  it('names every pair once and resolves its slug', () => {
    const ps = allPairs(FORMATS);
    const slugs = ps.map((p) => p.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(slugs).toContain('png-to-webp');
    expect(slugs).toContain('video-to-h264');
    expect(slugs).toContain('mp4-to-gif');
    for (const s of slugs) expect(resolveSlug(FORMATS, s)).toMatchObject({ kind: 'pair' });
    expect(resolveSlug(FORMATS, 'image')).toEqual({ kind: 'category', cat: 'image' });
    expect(resolveSlug(FORMATS, 'png-to-bmp')).toBeNull();
  });
});

describe('/convert, the hub (paste#42)', () => {
  it('shows the three categories, every pair and the server’s line', async () => {
    newTestApp();
    const r = await page(HubPage, '/convert', ALICE_U1, hubLoad, {}, { queue: { running: { from: 'video', to: 'h264', progress: 0.62, mine: false }, waiting: [{ from: 'png', to: 'webp', mine: false, position: 1 }], ended: [] } });
    const t = text(r.html);
    expect(t).toContain('Convert a file');
    for (const c of ['Images', 'Audio', 'Video']) expect(t).toContain(c);
    expect(t).toContain(`Every pair ${allPairs(FORMATS).length} pages, each one linkable`);
    expect(r.html).toContain('href="/convert/png-to-webp"');
    expect(r.html).toContain('href="/convert/video-to-h264"');
    // No file name from the server: it says "private paste", never a guess.
    expect(t).toContain('Now: private paste → H.264 MP4 , 62% · 1 waiting');
    expect(r.html).toContain('<a class="nav-page active" href="/convert">Convert</a>');
  });

  it('names the running file only when the server gives its name', async () => {
    newTestApp();
    const r = await page(HubPage, '/convert', ALICE_U1, hubLoad, {}, { queue: { running: { from: 'video', to: 'h264', fileName: 'launch-demo.mov', progress: 0.1, mine: false }, waiting: [], ended: [] } });
    expect(text(r.html)).toContain('Now: launch-demo.mov → H.264 MP4');
  });

  it('says so when the conversion service does not answer', async () => {
    newTestApp();
    const r = await page(HubPage, '/convert', ALICE_U1, hubLoad, {}, { formats: null });
    expect(r.data.formats).toBeNull();
    expect(text(r.html)).toContain('the conversion service did not answer');
  });
});

describe('/convert for a visitor who is not signed in', () => {
  it('the queue is signed-in only: no claim about what is converting', async () => {
    newTestApp();
    const anon = anonymous();
    const url = new URL('http://test.local/convert');
    const f = (async (i: RequestInfo | URL) => (String(i).endsWith('/queue') ? Response.json({ error: 'sign in' }, { status: 401 }) : Response.json(FORMATS))) as typeof fetch;
    const e = { url, locals: { identity: anon }, params: {}, request: new Request(url), fetch: f };
    const data = {
      ...(await layoutLoad(e as unknown as LayoutEvent)),
      ...((await hubLoad(e as unknown as Parameters<typeof hubLoad>[0])) as ConvertData),
    };
    expect(data.queue).toBeNull();
    const t = text(render(HubPage, { props: { data: data as unknown as Parameters<typeof HubPage>[1]['data'] } }).body);
    expect(t).toContain('One conversion runs at a time on this server.');
    expect(t).not.toContain('Nothing is converting now');
  });
});

describe('/convert/{category}', () => {
  it('image: the sample bench, the pairs and the limits', async () => {
    newTestApp();
    const r = await page(SlugPage, '/convert/image', ALICE_U1, slugLoad, { slug: 'image' });
    const t = text(r.html);
    expect(r.data.route).toEqual({ screen: 'category', cat: 'image' });
    expect(t).toContain('becomes tap a result to preview it');
    expect(t).toContain('Pairs');
    expect(t).toContain('50 MB');
    expect(t).toContain('One at a time');
    expect(t).toContain('you can have 10 waiting or running');
    // Results are buttons with a pressed state (the slider appears once the browser has encoded).
    expect(r.html).toMatch(/<button type="button" class="cv-row[^"]*"[^>]*aria-pressed="true"/);
    expect(t).toContain('Encoding in this browser…');
  });

  it('audio and video render their sample benches', async () => {
    newTestApp();
    for (const c of ['audio', 'video']) {
      const r = await page(SlugPage, `/convert/${c}`, ALICE_U1, slugLoad, { slug: c });
      expect(r.html).toContain('class="cv-bench"');
      expect(text(r.html)).toContain('Limits');
    }
  });
});

describe('/convert/{pair}', () => {
  it('starts empty: pick a file, the limits, a sample, and a phone bar', async () => {
    newTestApp();
    const r = await page(SlugPage, '/convert/png-to-webp', ALICE_U1, slugLoad, { slug: 'png-to-webp' });
    const t = text(r.html);
    expect(t).toContain('PNG to WebP');
    expect(t).toContain('Pick a PNG');
    expect(t).toContain('You will see every result before anything is converted.');
    expect(t).toContain('or try the sample');
    expect(r.html).toContain('class="cv-bar"');
  });

  it('the "From a paste" picker is a native <dialog>, not a div marked modal (review item 8)', async () => {
    newTestApp();
    const r = await page(SlugPage, '/convert/png-to-webp', ALICE_U1, slugLoad, { slug: 'png-to-webp' });
    expect(r.html).toMatch(/<dialog class="cv-sheet"[^>]*aria-labelledby="cv-sheet-h"/);
    expect(r.html).not.toContain('role="dialog"');
    expect(r.html).not.toContain('cv-sheet-scrim');
  });

  it('video to H.264 asks for an MP4 that may not play everywhere', async () => {
    newTestApp();
    const r = await page(SlugPage, '/convert/video-to-h264', ALICE_U1, slugLoad, { slug: 'video-to-h264' });
    expect(text(r.html)).toContain('Pick an MP4 that may not play everywhere');
  });

  it('an unknown pair is a 404; a silent service a 503', async () => {
    newTestApp();
    await expect(page(SlugPage, '/convert/png-to-bmp', ALICE_U1, slugLoad, { slug: 'png-to-bmp' })).rejects.toMatchObject({ status: 404 });
    await expect(page(SlugPage, '/convert/png-to-webp', ALICE_U1, slugLoad, { slug: 'png-to-webp' }, { formats: null })).rejects.toMatchObject({ status: 503 });
  });

  it('copes with targets this page has no browser encoder for (AVIF, HEIC in)', async () => {
    newTestApp();
    const wide: Formats = JSON.parse(JSON.stringify(FORMATS));
    const img = wide.categories.find((c) => c.id === 'image')!;
    img.pairs.push({ from: 'png', to: 'avif', label: 'PNG → AVIF', ext: 'avif', mime: 'image/avif', accept: ['image/png'], lossy: true, options: { quality: 60 }, predict: { kind: 'browser-encode' } });
    img.pairs.push({ from: 'heic', to: 'jpeg', label: 'HEIC → JPEG', ext: 'jpg', mime: 'image/jpeg', accept: ['image/heic'], lossy: true, options: { quality: 85 }, predict: { kind: 'browser-encode' } });
    const r = await page(SlugPage, '/convert/heic-to-jpg', ALICE_U1, slugLoad, { slug: 'heic-to-jpg' }, { formats: wide });
    expect(text(r.html)).toContain('Pick an HEIC');
    const cat = await page(SlugPage, '/convert/image', ALICE_U1, slugLoad, { slug: 'image' }, { formats: wide });
    expect(text(cat.html)).toContain('AVIF');
  });
});

describe('the "From a paste" sheet lists only the caller’s own files', () => {
  it('alice sees hers, never bob’s; anonymous sees none', async () => {
    const app = newTestApp();
    await filePaste(app.store, 'alic0001', 'u1', 'photo.png', 'image/png');
    await filePaste(app.store, 'bobb0001', 'u2', 'secret.png', 'image/png');
    expect(pickPastes(ALICE_U1).map((p) => p.id)).toEqual(['alic0001']);
    expect(pickPastes(BOB).map((p) => p.id)).toEqual(['bobb0001']);
    expect(pickPastes({ ...ALICE_U1, userId: '' })).toEqual([]);
    expect(pickPastes(ALICE_U1)[0].files[0]).toMatchObject({ url: '/alic0001/raw', dl: '/alic0001/dl', label: 'photo.png' });
  });

  it('an image over the conversion cap gets the type icon, not its full bytes as a thumbnail', async () => {
    const app = newTestApp();
    const cap = FORMATS.categories.find((c) => c.id === 'image')!.caps.maxBytes;
    await filePaste(app.store, 'smal0001', 'u1', 'small.png', 'image/png');
    await filePaste(app.store, 'huge0001', 'u1', 'huge.png', 'image/png', 60 * 1024 * 1024);
    expect(60 * 1024 * 1024).toBeGreaterThan(cap);
    const r = await page(SlugPage, '/convert/png-to-webp', ALICE_U1, slugLoad, { slug: 'png-to-webp' });
    expect(r.html).toContain('src="/smal0001/raw"');
    expect(r.html).not.toContain('/huge0001/raw');
    // Same row as before, with the picture icon in the thumbnail box.
    const row = r.html.slice(r.html.indexOf('huge.png'));
    expect(text(row.slice(0, row.indexOf('</button>')))).toContain('image · PNG · 60.0 MiB');
    const ic = row.slice(row.indexOf('class="ic"'));
    expect(ic.slice(0, ic.indexOf('</span>'))).toMatch(/<svg[^>]*><rect x="1.5" y="2.5"/);
  });
});

describe('the client API maps refusals to statuses', () => {
  it('429, 413 and a DELETE of an ended job', async () => {
    const f = (status: number, body: unknown) => mockApi(() => Response.json(body, { status }));
    await expect(startConvert('abc', '', 'webp', f(429, { error: 'queue full' }))).rejects.toMatchObject({ status: 429 });
    const e = await startConvert('abc', '', 'webp', f(413, { error: 'too big' })).catch((x) => x);
    expect(e).toBeInstanceOf(ConvertError);
    expect(e.message).toContain('too big');
    await expect(cancelJob('j1', f(404, {}))).resolves.toBeUndefined();
    await expect(cancelJob('j1', f(409, { error: 'already ended' }))).rejects.toMatchObject({ status: 409 });
  });
});

describe('caps the browser checks before submitting (paste#37 probes pixels and length later)', () => {
  it('a 40 s video cannot become a GIF; a 4 h video’s sound is over the audio cap', () => {
    const ps = allPairs(FORMATS);
    const caps = Object.fromEntries(FORMATS.categories.map((c) => [c.id, c.caps]));
    const vid = (dur: number): Source => ({ key: 'v', name: 'v.mp4', kind: 'video', fmt: 'hevc', size: 50 << 20, dur, audio: { codec: 'AAC', ceil: 16 }, plain: false });
    const off = (s: Source, to: string) => targetsFor(s, ps, caps).find((t) => t.pair.to === to)?.off;
    expect(off(vid(20), 'gif')).toBeNull();
    expect(off(vid(40), 'gif')).toContain('GIF takes 30 s at most');
    expect(off(vid(600), 'mp3')).toBeNull();
    expect(off(vid(4 * 3600), 'mp3')).toContain('sound takes');
    expect(off({ ...vid(60), audio: null }, 'mp3')).toBe('No sound track in this video');
  });
});
