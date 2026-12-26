// paste#9: H.264 copies. The queue, storage and REST surface run against a fake ffmpeg (a
// shell script); one test runs the real ffmpeg end to end when it is installed.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ALICE_U1, call, ident, json, jsonInit, multipartBody, newTestApp } from '../../../test/helpers';
import { app } from './app';
import { Converter, ConvertError, ffmpegMemory, h264Args, memoryBudget, outNameFor, setConvertTools, stemOf } from './convert';
import { probeVideo, type MediaFacts } from './media';
import { MemoryObjectStore, Store, type ObjectStore } from './storage';
import type { Probe } from './storage/store';

const HEVC10: MediaFacts = { videoCodec: 'hevc', profile: 'Main 10', bitDepth: 10, durationSec: 2, codecs: 'hvc1.2.4.L120.B0' };
const H264: MediaFacts = { videoCodec: 'h264', profile: 'High', bitDepth: 8, codecs: 'avc1.640028' };
/** 'H' = HEVC 10-bit, 'B' = the same in 4K, 'A' = H.264, else not a video. */
const fakeProbe: Probe = async (file) => {
  const b = fs.readFileSync(file);
  return b[0] === 0x48 ? HEVC10 : b[0] === 0x41 ? H264 : b[0] === 0x42 ? { ...HEVC10, width: 3840, height: 2160 } : null;
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

/** A fake ffmpeg: copies "A-" + the input to the output (the last argument) and reports progress. */
function fakeTools(exitCode = 0): void {
  const d = tmp('paste-fake-ffmpeg-');
  const ffmpeg = path.join(d, 'ffmpeg');
  fs.writeFileSync(ffmpeg, `#!/bin/sh
for a in "$@"; do out="$a"; done
prev=""; for a in "$@"; do if [ "$prev" = "-i" ]; then in="$a"; fi; prev="$a"; done
if [ ${exitCode} -ne 0 ]; then echo "Conversion failed: boom" >&2; exit ${exitCode}; fi
printf 'out_time_us=1000000\\nprogress=continue\\n'
{ printf 'A-'; cat "$in"; } > "$out"
printf 'out_time_us=2000000\\nprogress=end\\n'
`);
  fs.chmodSync(ffmpeg, 0o755);
  const ffprobe = path.join(d, 'ffprobe');
  fs.writeFileSync(ffprobe, '#!/bin/sh\necho bt709\n');
  fs.chmodSync(ffprobe, 0o755);
  setConvertTools(ffmpeg, ffprobe);
}

function store(objects: ObjectStore | null): Store {
  const s = Store.open(tmp('paste-convert-'), { objects, probe: fakeProbe });
  cleanups.push(() => s.close());
  return s;
}
async function videoPaste(s: Store, id: string, bytes = 'H-video', filename = 'Launch Demo.MP4'): Promise<void> {
  const w = await s.writePasteBytes(id, 'video', Buffer.from(bytes));
  s.createPaste({
    id, kind: 'video', filename, contentType: 'video/mp4', size: w.size, blobRef: w.ref, storage: w.storage,
    language: '', visibility: 'unlisted', ownerId: 'u1', ownerName: 'alice', createdAt: new Date(), updatedAt: null, expiresAt: null,
    passwordHash: '', passwordGenerated: false,
  });
}
async function readAttachment(s: Store, id: string, name: string): Promise<string> {
  const { open } = s.openAttachmentContent(id, name);
  return Buffer.from(await new Response(await open()).arrayBuffer()).toString();
}

describe('memory', () => {
  it('estimates from the picture and reads the container\'s limit', () => {
    expect(Math.round(ffmpegMemory(1920, 1080) / 1e6)).toBe(284);
    expect(Math.round(ffmpegMemory(3840, 2160) / 1e6)).toBe(446);
    expect(memoryBudget(() => 'max\n')).toBeNull();
    expect(memoryBudget(() => { throw new Error('ENOENT'); })).toBeNull();
    // 512 MiB, less this process and a 64 MiB margin.
    const b = memoryBudget((f) => (f.endsWith('memory.max') ? String(512 * 2 ** 20) : ''))!;
    expect(b).toBeLessThan(448 * 2 ** 20);
    expect(b).toBeGreaterThan(448 * 2 ** 20 - process.memoryUsage().rss - 2 ** 20);
  });
});

describe('naming and arguments', () => {
  it('names the copy after the source, in the attachment alphabet, never over another file', async () => {
    expect(stemOf('Launch Demo (final).MOV')).toBe('launch-demo-final');
    expect(stemOf('clip.h264.mp4')).toBe('clip.h264');
    expect(stemOf('...')).toBe('');
    const s = store(null);
    await videoPaste(s, 'vid00001');
    expect(outNameFor(s, 'vid00001', 'clip')).toBe('clip.h264.mp4');
    await s.addAttachmentStream('vid00001', 'clip.h264.mp4', 'video/mp4', [Buffer.from('x')]);
    expect(outNameFor(s, 'vid00001', 'clip')).toBe('clip.h264-2.mp4');
  });

  it('asks ffmpeg for H.264 High 8-bit 4:2:0, AAC, faststart; tone-maps HDR first', () => {
    const a = h264Args('in', 'out.mp4', false).join(' ');
    expect(a).toContain('-c:v libx264');
    expect(a).toContain('-pix_fmt yuv420p');
    expect(a).toContain('-c:a aac');
    expect(a).toContain('-movflags +faststart');
    expect(a).toContain('-map 0:a:0?');
    expect(a).toContain("scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease");
    // Decoding single-threaded, before the input: the decoder's frames are most of the memory.
    expect(a.indexOf('-threads 1')).toBeLessThan(a.indexOf('-i in'));
    expect(a).not.toContain('tonemap');
    expect(h264Args('in', 'out.mp4', true).join(' ')).toContain('tonemap=hable');
    expect(h264Args('in', 'out.mp4', true).at(-1)).toBe('out.mp4');
  });
});

const backends: [string, () => ObjectStore | null][] = [['data directory', () => null], ['object store', () => new MemoryObjectStore()]];

describe.each(backends)('the queue (%s)', (_n, objects) => {
  beforeAll(() => fakeTools());

  it('adds the copy next to the original; asking again returns the same conversion', async () => {
    fakeTools();
    const s = store(objects());
    await videoPaste(s, 'vid00001');
    const conv = new Converter(s);
    const c = conv.request('vid00001', '');
    expect(c).toMatchObject({ status: 'queued', outName: 'launch-demo.h264.mp4' });
    await conv.idle();
    expect(s.getConversion('vid00001', '', c.blobRef)).toMatchObject({ status: 'done', progress: 100 });
    // Both downloadable: the original is untouched, the copy is an attachment.
    expect(Buffer.from(await new Response(await s.openPasteContent(s.getPaste('vid00001'))).arrayBuffer()).toString()).toBe('H-video');
    expect(await readAttachment(s, 'vid00001', 'launch-demo.h264.mp4')).toBe('A-H-video');
    // The copy is probed like any upload.
    expect(s.getMedia('vid00001', 'launch-demo.h264.mp4', s.getAttachment('vid00001', 'launch-demo.h264.mp4').blobRef)).toEqual(H264);
    expect(conv.request('vid00001', '').status).toBe('done');
    expect(s.listAttachments('vid00001')).toHaveLength(1);
  });

  it('converts a video attachment; refuses the copy itself, an H.264 video and a non-video', async () => {
    fakeTools();
    const s = store(objects());
    await videoPaste(s, 'vid00002', 'A-plain');
    await s.addAttachmentStream('vid00002', 'clip.mov', '', [Buffer.from('H-mov')]);
    await s.addAttachmentStream('vid00002', 'notes.txt', 'text/plain', [Buffer.from('hi')]);
    const conv = new Converter(s);
    conv.request('vid00002', 'clip.mov');
    await conv.idle();
    expect(await readAttachment(s, 'vid00002', 'clip.h264.mp4')).toBe('A-H-mov');
    const refuse = (name: string) => {
      try {
        conv.request('vid00002', name);
      } catch (e) {
        return (e as ConvertError).status;
      }
      return 0;
    };
    expect(refuse('clip.h264.mp4')).toBe(409);
    expect(refuse('')).toBe(409); // already H.264
    expect(refuse('notes.txt')).toBe(400);
    expect(() => conv.request('vid00002', 'missing.mp4')).toThrow();
  });

  it('records a failure with ffmpeg\'s words, and a retry runs again', async () => {
    fakeTools(1);
    const s = store(objects());
    await videoPaste(s, 'vid00003');
    const conv = new Converter(s);
    const c = conv.request('vid00003', '');
    await conv.idle();
    expect(s.getConversion('vid00003', '', c.blobRef)).toMatchObject({ status: 'failed', error: 'Conversion failed: boom' });
    expect(s.listAttachments('vid00003')).toHaveLength(0);
    fakeTools();
    expect(conv.request('vid00003', '').status).toBe('queued');
    await conv.idle();
    expect(s.getConversion('vid00003', '', c.blobRef)?.status).toBe('done');
  });

  it('a restart runs queued conversions; one that was running fails instead of running again', async () => {
    fakeTools();
    const s = store(objects());
    await videoPaste(s, 'vid00004');
    await videoPaste(s, 'vid00007');
    const ref = s.getPaste('vid00004').blobRef;
    const ref7 = s.getPaste('vid00007').blobRef;
    const now = new Date();
    s.putConversion({ pasteId: 'vid00004', name: '', blobRef: ref, status: 'queued', progress: 0, outName: 'launch-demo.h264.mp4', createdAt: now, updatedAt: now });
    s.putConversion({ pasteId: 'vid00007', name: '', blobRef: ref7, status: 'running', progress: 40, outName: 'launch-demo.h264.mp4', createdAt: now, updatedAt: now });
    const conv = new Converter(s);
    conv.resume();
    await conv.idle();
    expect(s.getConversion('vid00004', '', ref)?.status).toBe('done');
    expect(await readAttachment(s, 'vid00004', 'launch-demo.h264.mp4')).toBe('A-H-video');
    expect(s.getConversion('vid00007', '', ref7)).toMatchObject({ status: 'failed', error: 'the server restarted while it was converting; try again' });
    expect(s.listAttachments('vid00007')).toHaveLength(0);
  });

  it('refuses a video too large for the memory left, and says why', async () => {
    fakeTools();
    const s = store(objects());
    const w = await s.writePasteBytes('vid00008', 'video', Buffer.from('B-video'));
    s.createPaste({ id: 'vid00008', kind: 'video', filename: 'big.mp4', contentType: 'video/mp4', size: w.size, blobRef: w.ref, storage: w.storage,
      language: '', visibility: 'unlisted', ownerId: 'u1', ownerName: 'alice', createdAt: new Date(), updatedAt: null, expiresAt: null, passwordHash: '', passwordGenerated: false });
    const tight = new Converter(s, undefined, () => 300e6);
    let err: ConvertError | null = null;
    try {
      tight.request('vid00008', '');
    } catch (e) {
      err = e as ConvertError;
    }
    expect(err?.status).toBe(507);
    expect(err?.message).toBe('a 3840×2160 video needs about 446 MB to convert, and this server has 300 MB to spare');
    // Recorded, so Edit says why.
    expect(s.listConversions('vid00008')).toMatchObject([{ status: 'failed', error: err?.message }]);
    expect(new Converter(s, undefined, () => 1e9).request('vid00008', '').status).toBe('queued');
  });

  it('a paste deleted while it waits fails quietly and adds nothing', async () => {
    fakeTools();
    const s = store(objects());
    await videoPaste(s, 'vid00005');
    await videoPaste(s, 'vid00006');
    const conv = new Converter(s);
    conv.request('vid00005', '');
    conv.request('vid00006', '');
    await s.deletePaste('vid00006');
    await conv.idle();
    expect(s.listConversions('vid00006')).toEqual([]);
    expect(s.getConversion('vid00005', '', s.getPaste('vid00005').blobRef)?.status).toBe('done');
  });
});

describe('REST: /api/pastes/{id}/convert and create with convert=h264', () => {
  beforeAll(() => fakeTools());

  async function create(fields: { name: string; value: string }[] = [], visibility = 'unlisted'): Promise<string> {
    const { body, contentType } = multipartBody([
      { name: 'file', filename: 'clip.mp4', data: Buffer.from('H-video'), contentType: 'video/mp4' },
      { name: 'visibility', value: visibility }, ...fields,
    ]);
    const r = await json<{ id: string }>(await call('POST', '/api/pastes', { body, headers: { 'Content-Type': contentType }, identity: ALICE_U1 }));
    return r.id;
  }

  it('the owner converts and reads the state; others are refused, a private paste stays a 404', async () => {
    fakeTools();
    newTestApp({}, { probe: fakeProbe });
    const id = await create();
    const res = await call('POST', `/api/pastes/${id}/convert`, { identity: ALICE_U1 });
    expect(res.status).toBe(202);
    expect(await json(res)).toMatchObject({ name: '', status: 'queued', output: { name: 'clip.h264.mp4', url: `http://test.local/${id}/files/clip.h264.mp4` } });
    await app().converter.idle();
    expect(await json(await call('GET', `/api/pastes/${id}/convert`, { identity: ALICE_U1 }))).toMatchObject({ conversions: [{ status: 'done', progress: 100 }] });
    const bob = ident('u2', 'bob');
    expect((await call('POST', `/api/pastes/${id}/convert`, { identity: bob })).status).toBe(403);
    expect((await call('GET', `/api/pastes/${id}/convert`, { identity: bob })).status).toBe(403);
    const priv = await create([], 'private');
    expect((await call('POST', `/api/pastes/${priv}/convert`, { identity: bob })).status).toBe(404);
    expect((await call('POST', `/api/pastes/${id}/convert`, jsonInit({ name: 'nope.mp4' }, ALICE_U1))).status).toBe(404);
    expect((await call('POST', `/api/pastes/zzzzzzzz/convert`, { identity: ALICE_U1 })).status).toBe(404);
  });

  it('"convert=h264" on create queues the copy; without it nothing is converted', async () => {
    fakeTools();
    newTestApp({}, { probe: fakeProbe });
    const id = await create([{ name: 'convert', value: 'h264' }]);
    await app().converter.idle();
    expect(app().store.listAttachments(id).map((a) => a.name)).toEqual(['clip.h264.mp4']);
    const plain = await create();
    await app().converter.idle();
    expect(app().store.listAttachments(plain)).toEqual([]);
  });
});

// The real thing, where ffmpeg with libx265 and libx264 is installed (not in CI's Node image).
const hasFfmpeg = (() => {
  try {
    const enc = execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' });
    return enc.includes('libx265') && enc.includes('libx264');
  } catch {
    return false;
  }
})();

describe.skipIf(!hasFfmpeg)('real ffmpeg', () => {
  it('turns a 10-bit HEVC clip into H.264 8-bit 4:2:0 with its sound, original kept', async () => {
    setConvertTools('ffmpeg', 'ffprobe');
    const d = tmp('paste-real-ffmpeg-');
    const src = path.join(d, 'hevc10.mp4');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1', '-x265-params', 'log-level=error', '-c:a', 'aac', '-shortest', src]);
    const s = Store.open(tmp('paste-real-store-'), { probe: probeVideo });
    cleanups.push(() => s.close());
    const w = await s.writePasteBytes('real0001', 'video', fs.readFileSync(src));
    s.createPaste({ id: 'real0001', kind: 'video', filename: 'hevc10.mp4', contentType: 'video/mp4', size: w.size, blobRef: w.ref, storage: w.storage,
      language: '', visibility: 'unlisted', ownerId: 'u1', ownerName: 'alice', createdAt: new Date(), updatedAt: null, expiresAt: null, passwordHash: '', passwordGenerated: false });
    expect(s.getMedia('real0001', '', w.ref)).toMatchObject({ videoCodec: 'hevc', bitDepth: 10 });
    const conv = new Converter(s);
    const c = conv.request('real0001', '');
    await conv.idle();
    expect(s.getConversion('real0001', '', c.blobRef)).toMatchObject({ status: 'done' });
    const a = s.getAttachment('real0001', 'hevc10.h264.mp4');
    expect(s.getMedia('real0001', a.name, a.blobRef)).toMatchObject({ videoCodec: 'h264', bitDepth: 8, pixFmt: 'yuv420p', audioCodec: 'aac', width: 320, height: 240 });
    expect(s.getPaste('real0001').blobRef).toBe(w.ref);
  }, 60_000);
});
