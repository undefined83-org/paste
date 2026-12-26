// paste#9 on the pages: Edit lists the paste's videos with the "may not play everywhere" tag
// (design C2), and the view page offers a video's H.264 copy to a browser that can't play the
// original, in the player and in rendered markdown.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Component } from 'svelte';
import { render } from 'svelte/server';
import { ALICE_U1, newTestApp } from '../../test/helpers';
import type { Identity } from '#lib/server/auth/identity.ts';
import { setConvertTools } from '#lib/server/convert.ts';
import type { MediaFacts } from '#lib/server/media.ts';
import type { Store } from '#lib/server/storage/index.ts';
import type { Probe } from '#lib/server/storage/store.ts';
import { load as layoutLoad } from './+layout.server';
import { load as viewLoad } from './[id=pasteid]/+page.server';
import ViewPage from './[id=pasteid]/+page.svelte';
import { load as editLoad } from './[id=pasteid]/edit/+page.server';
import EditPage from './[id=pasteid]/edit/+page.svelte';

const HEVC10: MediaFacts = { videoCodec: 'hevc', profile: 'Main 10', bitDepth: 10, width: 1920, height: 1080, codecs: 'hvc1.2.4.L120.B0', contentType: 'video/mp4; codecs="hvc1.2.4.L120.B0"' };
const H264: MediaFacts = { videoCodec: 'h264', profile: 'High', bitDepth: 8, codecs: 'avc1.640028' };
const fakeProbe: Probe = async (file) => {
  const b = fs.readFileSync(file);
  return b[0] === 0x48 ? HEVC10 : b[0] === 0x41 ? H264 : null;
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
function fakeFfmpeg(): void {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-fake-ffmpeg-'));
  cleanups.push(() => fs.rmSync(d, { recursive: true, force: true }));
  const f = path.join(d, 'ffmpeg');
  fs.writeFileSync(f, '#!/bin/sh\nfor a in "$@"; do out="$a"; done\nprintf A-copy > "$out"\n');
  fs.chmodSync(f, 0o755);
  const p = path.join(d, 'ffprobe');
  fs.writeFileSync(p, '#!/bin/sh\necho\n');
  fs.chmodSync(p, 0o755);
  setConvertTools(f, p);
}

type LayoutEvent = Parameters<typeof layoutLoad>[0];
type LayoutData = Exclude<Awaited<ReturnType<typeof layoutLoad>>, void>;

async function page<P extends { data: object }, E, R>(
  component: Component<P>,
  pathAndQuery: string,
  identity: Identity,
  load: (e: E) => R,
  params: Record<string, string>,
): Promise<{ html: string; data: LayoutData & Exclude<Awaited<R>, void> }> {
  const url = new URL('http://test.local' + pathAndQuery);
  const e = { url, locals: { identity }, params, request: new Request(url) };
  const data = {
    ...(await layoutLoad(e as unknown as LayoutEvent)),
    ...(await load(e as unknown as E)),
  } as LayoutData & Exclude<Awaited<R>, void>;
  return { html: render(component, { props: { data } as unknown as P }).body, data };
}

async function videoPaste(st: Store, id: string): Promise<void> {
  const w = await st.writePasteBytes(id, 'video', Buffer.from('H-video'));
  st.createPaste({ id, kind: 'video', filename: 'launch-demo.mp4', contentType: 'video/mp4', size: w.size, blobRef: w.ref, storage: w.storage,
    language: '', visibility: 'unlisted', ownerId: 'u1', ownerName: 'alice', createdAt: new Date(), updatedAt: null, expiresAt: null, passwordHash: '', passwordGenerated: false });
}

describe('Edit lists the videos with the format tag (paste#9, C2)', () => {
  it('before and after the H.264 copy', async () => {
    fakeFfmpeg();
    const app = newTestApp({}, { probe: fakeProbe });
    await videoPaste(app.store, 'vid00001');
    const before = await page(EditPage, '/vid00001/edit', ALICE_U1, editLoad, { id: 'vid00001' });
    expect(before.data.videos).toEqual([{ name: '', display: 'launch-demo.mp4', size: '7 B', label: 'HEVC 10-bit', check: '/codecs?type=video%2Fmp4%3B%20codecs%3D%22hvc1.2.4.L120.B0%22&label=HEVC%2010-bit', conversion: null }]);
    expect(before.html).toContain('data-video-chip=""');
    expect(before.html).toMatch(/class="v-tag[^"]*"[^>]*>.*HEVC 10-bit/s);
    app.converter.request('vid00001', '');
    await app.converter.idle();
    const after = await page(EditPage, '/vid00001/edit', ALICE_U1, editLoad, { id: 'vid00001' });
    // The copy is not listed as a video of its own; the original's tag says it has one.
    expect(after.data.videos).toHaveLength(1);
    expect(after.data.videos[0].conversion).toMatchObject({ status: 'done', output: { name: 'launch-demo.h264.mp4' } });
    expect(after.html).toContain('+ H.264');
  });
});

describe('the view page offers the H.264 copy (paste#9)', () => {
  it('a video paste: the player gets the copy', async () => {
    fakeFfmpeg();
    const app = newTestApp({}, { probe: fakeProbe });
    await videoPaste(app.store, 'vid00002');
    const none = await page(ViewPage, '/vid00002', ALICE_U1, viewLoad, { id: 'vid00002' });
    expect(none.data.copy).toBeNull();
    app.converter.request('vid00002', '');
    await app.converter.idle();
    const v = await page(ViewPage, '/vid00002', ALICE_U1, viewLoad, { id: 'vid00002' });
    expect(v.data.copy).toBe('/vid00002/files/launch-demo.h264.mp4');
    // The original typed with its codecs first, so a browser that can't decode it takes the copy.
    expect(v.html).toContain('<source src="/vid00002/raw" type="video/mp4; codecs=&quot;hvc1.2.4.L120.B0&quot;"/>');
    expect(v.html).toContain('<source src="/vid00002/files/launch-demo.h264.mp4" type="video/mp4"/>');
  });

  it('a markdown paste: an embedded video with a copy gets both sources', async () => {
    fakeFfmpeg();
    const app = newTestApp({}, { probe: fakeProbe });
    const w = app.store.putBlob('note0001', '# Demo\n\n![](attachment://clip.mov)\n\n![](attachment://other.mp4)\n');
    app.store.createPaste({ id: 'note0001', kind: 'text', filename: 'notes.md', contentType: 'text/markdown', size: 10, blobRef: w.ref, language: 'md',
      visibility: 'unlisted', ownerId: 'u1', ownerName: 'alice', createdAt: new Date(), updatedAt: null, expiresAt: null, passwordHash: '', passwordGenerated: false });
    await app.store.addAttachmentStream('note0001', 'clip.mov', 'video/quicktime', [Buffer.from('H-mov')]);
    await app.store.addAttachmentStream('note0001', 'other.mp4', 'video/mp4', [Buffer.from('H-other')]);
    app.converter.request('note0001', 'clip.mov');
    await app.converter.idle();
    const v = await page(ViewPage, '/note0001', ALICE_U1, viewLoad, { id: 'note0001' });
    const html = v.data.rendered as string;
    expect(html).toContain('<video controls="" preload="metadata"><source src="/note0001/files/clip.mov" type="video/quicktime; codecs=&#34;hvc1.2.4.L120.B0&#34;"></source><source src="/note0001/files/clip.h264.mp4" type="video/mp4"></source></video>');
    // Without a copy, as before.
    expect(html).toContain('<video controls="" preload="metadata" src="/note0001/files/other.mp4"></video>');
    expect(v.data.attachments.find((a: { name: string }) => a.name === 'clip.mov')?.copy).toBe('/note0001/files/clip.h264.mp4');
  });
});
