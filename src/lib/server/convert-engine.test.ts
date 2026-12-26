// paste#37: the conversion engine. Jobs, caps, cancel, scratch directories and leases run
// against a fake ffmpeg (a shell script that logs its arguments); the #39-#41 conversions run
// against the real ffmpeg where it is installed.
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALICE_U1, call, callPipeline, ident, json, jsonInit, newTestApp } from '../../../test/helpers';
import { app } from './app';
import {
  audioArgs,
  checkCaps,
  Converter,
  ConvertError,
  gifToMp4Args,
  h264Args,
  imageArgs,
  jobResp,
  mp4ToGifArgs,
  probeMedia,
  queueResp,
  QUEUE_CAP,
  setConvertTools,
  setFormatCapabilities,
  sweepScratch,
} from './convert';
import {
  AUDIO_FORMAT_WHITELIST,
  FFMPEG_PROTOCOL_WHITELIST,
  FFPROBE_PROTOCOL_WHITELIST,
  IMAGE_FORMAT_WHITELIST,
  MEDIA_FORMAT_WHITELIST,
  VIDEO_FORMAT_WHITELIST,
} from './media';
import { buildRegistry, type FfmpegCaps } from './convert-formats';
import type { Identity } from './auth/identity';
import type { TokenScope } from './auth/token-policy';
import { McpServer } from './mcp/server';
import { DB_FILENAME, MemoryObjectStore, NameTakenError, S3ObjectStore, Store, type ConversionJob } from './storage';

const set = (s: string) => new Set(s.split(' '));
const FULL_CAPS: FfmpegCaps = {
  version: [7, 1],
  encoders: set('mjpeg png libwebp libaom-av1 libmp3lame aac libopus flac pcm_s16le libx264 gif'),
  decoders: set('png mjpeg webp gif libdav1d hevc'),
  muxers: set('image2 webp avif mp3 ipod ogg flac wav mp4 gif'),
  demuxers: set('mov,mp4,m4a,3gp,3g2,mj2'),
  avifRoundTrip: true,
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

let scratch = '';
let fake = '';
const savedScratch = process.env.CONVERT_SCRATCH_DIR;
beforeAll(() => {
  fake = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-engine-fake-'));
});
afterAll(() => {
  fs.rmSync(fake, { recursive: true, force: true });
  if (savedScratch === undefined) delete process.env.CONVERT_SCRATCH_DIR;
  else process.env.CONVERT_SCRATCH_DIR = savedScratch;
});
beforeEach(() => {
  scratch = tmp('paste-engine-scratch-');
  process.env.CONVERT_SCRATCH_DIR = scratch;
});

/**
 * A fake ffmpeg: logs its arguments (one per line) to <fake>/args, copies "X-" + the input to the
 * output (the last argument), and while <fake>/slow exists keeps "converting".
 */
function fakeTools(): { args: () => string[]; slow: (on: boolean) => void; pid: () => number; probe: (j: object | null) => void } {
  const ffmpeg = path.join(fake, 'ffmpeg');
  fs.writeFileSync(ffmpeg, `#!/bin/sh
echo $$ > "${fake}/pid"
: > "${fake}/args"; for a in "$@"; do printf '%s\\n' "$a" >> "${fake}/args"; out="$a"; done
prev=""; for a in "$@"; do if [ "$prev" = "-i" ]; then in="$a"; fi; prev="$a"; done
printf 'out_time_us=1000000\\nprogress=continue\\n'
while [ -e "${fake}/slow" ]; do sleep 0.05; done
{ printf 'X-'; cat "$in"; } > "$out"
printf 'progress=end\\n'
`);
  fs.chmodSync(ffmpeg, 0o755);
  const ffprobe = path.join(fake, 'ffprobe');
  // Answers with <fake>/probe.json when there is one, else fails (ffprobe can't tell).
  fs.writeFileSync(ffprobe, `#!/bin/sh\n[ -e "${fake}/probe.json" ] && exec cat "${fake}/probe.json"\nexit 1\n`);
  fs.chmodSync(ffprobe, 0o755);
  setConvertTools(ffmpeg, ffprobe);
  setFormatCapabilities(FULL_CAPS);
  for (const f of ['slow', 'args', 'pid', 'probe.json']) fs.rmSync(path.join(fake, f), { force: true });
  return {
    pid: () => Number(fs.readFileSync(path.join(fake, 'pid'), 'utf8')),
    probe: (j) => (j ? fs.writeFileSync(path.join(fake, 'probe.json'), JSON.stringify(j)) : fs.rmSync(path.join(fake, 'probe.json'), { force: true })),
    args: () => fs.readFileSync(path.join(fake, 'args'), 'utf8').split('\n').slice(0, -1),
    slow: (on) => (on ? fs.writeFileSync(path.join(fake, 'slow'), '') : fs.rmSync(path.join(fake, 'slow'), { force: true })),
  };
}

function store(): Store {
  const s = Store.open(tmp('paste-engine-store-'));
  cleanups.push(() => s.close());
  return s;
}
async function filePaste(s: Store, id: string, o: { kind?: string; filename?: string; contentType?: string; owner?: string; visibility?: string; size?: number; passwordHash?: string; bytes?: string } = {}) {
  const w = await s.writePasteBytes(id, (o.kind ?? 'image') as 'image', Buffer.from(o.bytes ?? 'png-bytes'));
  s.createPaste({
    id, kind: (o.kind ?? 'image') as 'image', filename: o.filename ?? 'Holiday.PNG', contentType: o.contentType ?? 'image/png', size: o.size ?? w.size, blobRef: w.ref,
    storage: w.storage, visibility: (o.visibility ?? 'unlisted') as 'unlisted', ownerId: o.owner ?? 'u1', ownerName: o.owner === 'u2' ? 'bob' : 'alice',
    createdAt: new Date(), passwordHash: o.passwordHash ?? '',
  });
}
async function readAttachment(s: Store, id: string, name: string): Promise<string> {
  const { open } = s.openAttachmentContent(id, name);
  return Buffer.from(await new Response(await open()).arrayBuffer()).toString();
}
async function until(f: () => boolean, ms = 5000) {
  const t0 = Date.now();
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const statusOf = (e: unknown) => (e instanceof ConvertError ? e.status : -1);
async function refused(p: Promise<unknown>): Promise<number> {
  try {
    await p;
  } catch (e) {
    return statusOf(e);
  }
  return 0;
}

describe('the H.264 copy is unchanged (paste#9 → engine)', () => {
  it('h264Args matches the paste#9 vector with explicit protocol and format whitelists', () => {
    const fit = "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2";
    const vector = (vf: string) => [
      '-hide_banner', '-nostdin', '-y', '-threads', '1',
      '-protocol_whitelist', FFMPEG_PROTOCOL_WHITELIST,
      '-format_whitelist', VIDEO_FORMAT_WHITELIST,
      '-i', 'IN',
      '-map', '0:v:0', '-map', '0:a:0?',
      '-filter_threads', '1', '-vf', vf,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
      '-x264-params', 'threads=2:lookahead-threads=1:rc-lookahead=10',
      '-c:a', 'aac', '-b:a', '160k',
      '-movflags', '+faststart',
      '-progress', 'pipe:1', '-nostats',
      'OUT',
    ];
    expect(h264Args('IN', 'OUT', false)).toEqual(vector(`${fit},format=yuv420p`));
    expect(h264Args('IN', 'OUT', true)).toEqual(
      vector(`zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,${fit},format=yuv420p`),
    );
  });

  it('every ffmpeg and ffprobe invocation enforces protocol and format whitelists before input', async () => {
    const vectors: [string, string[], string][] = [
      ['h264', h264Args('IN', 'OUT', false), VIDEO_FORMAT_WHITELIST],
      ['image', imageArgs('jpeg', 'IN', 'OUT'), IMAGE_FORMAT_WHITELIST],
      ['audio', audioArgs('mp3', 'IN', 'OUT', { bitrateKbps: 192 }), AUDIO_FORMAT_WHITELIST],
      ['gifToMp4', gifToMp4Args('IN', 'OUT'), 'gif'],
      ['mp4ToGif', mp4ToGifArgs('IN', 'OUT'), VIDEO_FORMAT_WHITELIST],
    ];
    for (const [label, args, wantFmt] of vectors) {
      const iIdx = args.indexOf('-i');
      const pIdx = args.indexOf('-protocol_whitelist');
      const fIdx = args.indexOf('-format_whitelist');
      expect(pIdx, label).toBeGreaterThan(-1);
      expect(fIdx, label).toBeGreaterThan(-1);
      expect(pIdx, label).toBeLessThan(iIdx);
      expect(fIdx, label).toBeLessThan(iIdx);
      expect(args[pIdx + 1], label).toBe(FFMPEG_PROTOCOL_WHITELIST);
      expect(args[fIdx + 1], label).toBe(wantFmt);
      for (const bad of ['hls', 'concat', 'dash', 'sdp']) {
        expect(args[fIdx + 1].split(','), label).not.toContain(bad);
      }
    }

    // Verify ffprobe invocations (probeMedia and transferOf) also enforce whitelists.
    const log = path.join(tmp('paste-probe-wl-'), 'ffprobe-args.log');
    const fakeFfprobe = path.join(path.dirname(log), 'ffprobe');
    fs.writeFileSync(
      fakeFfprobe,
      `#!/bin/sh\nprintf '%s\\n' "$@" >> "${log}"\nprintf '%s\\n' "---" >> "${log}"\nexit 1\n`,
    );
    fs.chmodSync(fakeFfprobe, 0o755);
    const t = fakeTools();
    setConvertTools(path.join(fake, 'ffmpeg'), fakeFfprobe);
    await probeMedia('/tmp/in');
    const s = store();
    await filePaste(s, 'vidwl001', { kind: 'video', filename: 'clip.mp4', contentType: 'video/mp4' });
    const conv = new Converter(s, undefined, () => null);
    conv.request('vidwl001', '', 'u1');
    await conv.idle();
    expect(t.args().indexOf('-protocol_whitelist')).toBeGreaterThan(-1);
    const calls = fs.readFileSync(log, 'utf8')
      .trim()
      .split('\n---\n')
      .map((block) => block.replace(/\n---$/, '').split('\n'));
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const callArgs of calls) {
      const pIdx = callArgs.indexOf('-protocol_whitelist');
      const fIdx = callArgs.indexOf('-format_whitelist');
      expect(pIdx).toBeGreaterThan(-1);
      expect(fIdx).toBeGreaterThan(-1);
      expect(callArgs[pIdx + 1]).toBe(FFPROBE_PROTOCOL_WHITELIST);
      expect([MEDIA_FORMAT_WHITELIST, VIDEO_FORMAT_WHITELIST]).toContain(callArgs[fIdx + 1]);
    }
  });

  it('the engine runs ffmpeg with exactly h264Args, via the legacy request and via {to:"h264"}', async () => {
    const t = fakeTools();
    const s = store();
    await filePaste(s, 'vid00001', { kind: 'video', filename: 'clip.mov', contentType: 'video/quicktime' });
    const conv = new Converter(s, undefined, () => null);
    conv.request('vid00001', '', 'u1');
    await conv.idle();
    const a = t.args();
    expect(a).toEqual(h264Args(a[a.indexOf('-i') + 1], a.at(-1)!, false));
    expect(s.listAttachments('vid00001').map((x) => x.name)).toEqual(['clip.h264.mp4']);
    await s.removeAttachment('vid00001', 'clip.h264.mp4');
    s.putConversion({ ...s.listJobs('vid00001')[0], status: 'failed' });
    const j = await conv.submit({ pasteId: 'vid00001', source: '', to: 'h264', ownerId: 'u1' });
    expect(j.target).toBe('h264');
    await conv.idle();
    const b = t.args();
    expect(b).toEqual(h264Args(b[b.indexOf('-i') + 1], b.at(-1)!, false));
  });
});

/**
 * A fake ffmpeg that ignores -fs: logs its arguments and pid to <fake>, writes `bytes` zeros to
 * the output, then (sleepSec) keeps going as the same pid.
 */
function bigTools(bytes: number, sleepSec = 0): { args: () => string[]; pid: () => number } {
  const ffmpeg = path.join(fake, 'ffmpeg');
  fs.writeFileSync(ffmpeg, `#!/bin/sh
echo $$ > "${fake}/pid"
: > "${fake}/args"; for a in "$@"; do printf '%s\\n' "$a" >> "${fake}/args"; out="$a"; done
head -c ${bytes} /dev/zero > "$out"
[ ${sleepSec} -gt 0 ] && exec sleep ${sleepSec}
exit 0
`);
  fs.chmodSync(ffmpeg, 0o755);
  const ffprobe = path.join(fake, 'ffprobe');
  fs.writeFileSync(ffprobe, '#!/bin/sh\nexit 1\n');
  fs.chmodSync(ffprobe, 0o755);
  setConvertTools(ffmpeg, ffprobe);
  setFormatCapabilities(FULL_CAPS);
  for (const f of ['args', 'pid']) fs.rmSync(path.join(fake, f), { force: true });
  return {
    args: () => fs.readFileSync(path.join(fake, 'args'), 'utf8').split('\n').slice(0, -1),
    pid: () => Number(fs.readFileSync(path.join(fake, 'pid'), 'utf8')),
  };
}

describe('the output cap (CONVERT_OUTPUT_MAX_BYTES, paste#38)', () => {
  it('an output past the cap fails the job with the reason, adds nothing, leaves no scratch; registry jobs pass -fs', async () => {
    const t = bigTools(5000);
    const s = store();
    await filePaste(s, 'img00001');
    const conv = new Converter(s, undefined, () => null, { maxOutputBytes: 4096 });
    const j = await conv.submit({ pasteId: 'img00001', source: '', to: 'jpeg', ownerId: 'u1' });
    await conv.idle();
    expect(s.getJob(j.id)).toMatchObject({ status: 'failed', error: 'the converted file would be larger than 4 KiB, the most this server writes; stopped' });
    expect(s.listAttachments('img00001')).toEqual([]);
    expect(fs.readdirSync(scratch)).toEqual([]);
    // ffmpeg itself is told to stop a byte past the cap: -fs, an output option, just before the output.
    const a = t.args();
    expect(a.slice(-3, -1)).toEqual(['-fs', '4097']);
  });

  it('a running ffmpeg is killed as soon as its output passes the cap (the H.264 copy too, its arguments unchanged)', async () => {
    const t = bigTools(50_000, 20);
    const s = store();
    await filePaste(s, 'vid00001', { kind: 'video', filename: 'clip.mov', contentType: 'video/quicktime' });
    const conv = new Converter(s, undefined, () => null, { maxOutputBytes: 10_000 });
    const t0 = Date.now();
    const j = conv.request('vid00001', '', 'u1');
    await conv.idle();
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(alive(t.pid())).toBe(false);
    expect(s.getJob(j.id)).toMatchObject({ status: 'failed', error: 'the converted file would be larger than 9.8 KiB, the most this server writes; stopped' });
    const a = t.args();
    expect(a).toEqual(h264Args(a[a.indexOf('-i') + 1], a.at(-1)!, false));
    expect(s.listAttachments('vid00001')).toEqual([]);
    expect(fs.readdirSync(scratch)).toEqual([]);
  }, 30_000);
});

describe('jobs', () => {
  it('converts an image to an attachment, records size, and dedupes a repeat request', async () => {
    const t = fakeTools();
    const s = store();
    await filePaste(s, 'img00001');
    const conv = new Converter(s);
    const j = await conv.submit({ pasteId: 'img00001', source: '', to: 'jpeg', ownerId: 'u1' });
    expect(j).toMatchObject({ target: 'jpeg', sourceFormat: 'png', status: 'queued', outName: 'holiday.jpg', ownerId: 'u1' });
    await conv.idle();
    const done = s.getJob(j.id)!;
    expect(done).toMatchObject({ status: 'done', progress: 100, outSize: 11 });
    expect(await readAttachment(s, 'img00001', 'holiday.jpg')).toBe('X-png-bytes');
    expect(s.getAttachment('img00001', 'holiday.jpg').contentType).toBe('image/jpeg');
    expect(t.args()).toContain('mjpeg');
    expect((await conv.submit({ pasteId: 'img00001', source: '', to: 'jpeg', ownerId: 'u1' })).id).toBe(j.id);
    expect(jobResp(s, done, 'http://x')).toMatchObject({ state: 'done', progress: 1, output: { name: 'holiday.jpg', size: 11, url: 'http://x/img00001/files/holiday.jpg' } });
    // Output deleted: a new job.
    await s.removeAttachment('img00001', 'holiday.jpg');
    expect((await conv.submit({ pasteId: 'img00001', source: '', to: 'jpeg', ownerId: 'u1' })).id).not.toBe(j.id);
    await conv.idle();
    // The old H.264 listing still shows only H.264 rows.
    expect(s.listConversions('img00001')).toEqual([]);
  });

  it('415 for an unsupported pair, 413 over the caps, 429 at the per-user cap', async () => {
    fakeTools();
    const s = store();
    await filePaste(s, 'txt00001', { kind: 'text', filename: 'a.txt', contentType: 'text/plain' });
    await filePaste(s, 'img00002');
    await filePaste(s, 'big00001', { size: 51 * 2 ** 20 });
    const conv = new Converter(s);
    conv.stop(); // nothing runs: the jobs stay queued
    expect(await refused(conv.submit({ pasteId: 'txt00001', source: '', to: 'png', ownerId: 'u1' }))).toBe(415);
    expect(await refused(conv.submit({ pasteId: 'img00002', source: '', to: 'vp9', ownerId: 'u1' }))).toBe(415);
    expect(await refused(conv.submit({ pasteId: 'img00002', source: '', to: 'mp3', ownerId: 'u1' }))).toBe(415);
    expect(await refused(conv.submit({ pasteId: 'big00001', source: '', to: 'jpeg', ownerId: 'u1' }))).toBe(413);
    for (let i = 0; i < 4; i++) await s.addAttachmentStream('img00002', `p${i}.png`, 'image/png', [Buffer.from('x')]);
    let n = 0;
    for (const name of ['p0.png', 'p1.png', 'p2.png', 'p3.png']) {
      for (const to of ['jpeg', 'webp', 'avif']) {
        if (n++ < QUEUE_CAP) await conv.submit({ pasteId: 'img00002', source: name, to, ownerId: 'u1' });
        else expect(await refused(conv.submit({ pasteId: 'img00002', source: name, to, ownerId: 'u1' }))).toBe(429);
      }
    }
    expect(s.countActiveJobs('u1')).toBe(QUEUE_CAP);
    // Another user is not affected; a repeat of a queued job is not a new one.
    await filePaste(s, 'img00003', { owner: 'u2' });
    expect((await conv.submit({ pasteId: 'img00003', source: '', to: 'png'.replace('png', 'jpeg'), ownerId: 'u2' })).status).toBe('queued');
    expect((await conv.submit({ pasteId: 'img00002', source: 'p0.png', to: 'jpeg', ownerId: 'u1' })).status).toBe('queued');
  });

  it('caps by pixels and by seconds (MP4 → GIF at 30 s, audio at 3 h)', () => {
    const reg = buildRegistry(FULL_CAPS);
    const [image, audio, video] = reg.categories;
    const gif = video.pairs.find((p) => p.to === 'gif')!;
    expect(statusOf(catchErr(() => checkCaps(image, image.pairs[0], { width: 12_000, height: 9_000 })))).toBe(413);
    expect(catchErr(() => checkCaps(image, image.pairs[0], { width: 8000, height: 6000 }))).toBeNull();
    expect(statusOf(catchErr(() => checkCaps(video, gif, { durationSec: 31 })))).toBe(413);
    expect(catchErr(() => checkCaps(video, gif, { durationSec: 30.2 }))).toBeNull();
    expect(statusOf(catchErr(() => checkCaps(audio, audio.pairs[0], { durationSec: 3 * 3600 + 5 })))).toBe(413);
    expect(statusOf(catchErr(() => checkCaps(audio, audio.pairs[0], { size: 501 * 2 ** 20 })))).toBe(413);
  });

  it('cancels a queued job and a running one: nothing written, scratch removed', async () => {
    const t = fakeTools();
    const s = store();
    await filePaste(s, 'img00004');
    const conv = new Converter(s);
    t.slow(true);
    const running = await conv.submit({ pasteId: 'img00004', source: '', to: 'webp', ownerId: 'u1' });
    const queued = await conv.submit({ pasteId: 'img00004', source: '', to: 'jpeg', ownerId: 'u1' });
    await until(() => s.getJob(running.id)?.status === 'running' && fs.existsSync(path.join(fake, 'args')) && fs.readdirSync(scratch).length === 1);
    expect(jobResp(s, s.getJob(queued.id)!, '').position).toBe(1);
    const pid = t.pid();
    expect(alive(pid)).toBe(true);
    expect(conv.cancel(queued.id)).toBe(true);
    expect(conv.cancel(running.id)).toBe(true);
    // The fake stays blocked: only killing it lets the worker finish.
    await conv.idle();
    expect(alive(pid)).toBe(false);
    expect(fs.readdirSync(scratch)).toEqual([]);
    expect(s.getJob(running.id)?.status).toBe('cancelled');
    expect(s.getJob(queued.id)?.status).toBe('cancelled');
    expect(s.listAttachments('img00004')).toEqual([]);
    t.slow(false);
    expect(conv.cancel(running.id)).toBe(false);
    // Asking again after a cancel queues a new job.
    expect((await conv.submit({ pasteId: 'img00004', source: '', to: 'webp', ownerId: 'u1' })).id).not.toBe(running.id);
    await conv.idle();
  });

  it('a failed run leaves no scratch directory and no attachment', async () => {
    fakeTools();
    const s = store();
    await filePaste(s, 'img00005');
    const conv = new Converter(s);
    setConvertTools('/nonexistent/ffmpeg', '/nonexistent/ffprobe');
    setFormatCapabilities(FULL_CAPS);
    const j = await conv.submit({ pasteId: 'img00005', source: '', to: 'png'.replace('png', 'jpeg'), ownerId: 'u1' });
    await conv.idle();
    expect(s.getJob(j.id)).toMatchObject({ status: 'failed' });
    expect(s.getJob(j.id)?.error).toMatch(/ENOENT/);
    expect(s.listAttachments('img00005')).toEqual([]);
    expect(fs.readdirSync(scratch)).toEqual([]);
  });

  it('the start sweep removes job directories of dead processes and leaves live ones', () => {
    const dead = path.join(scratch, 'job-999999-abc-x1');
    const live = path.join(scratch, `job-${process.ppid}-abc-x2`);
    const other = path.join(scratch, 'unrelated');
    for (const d of [dead, live, other]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(dead, 'in'), 'x');
    expect(sweepScratch(scratch)).toEqual([dead]);
    expect(fs.readdirSync(scratch).sort()).toEqual([path.basename(live), 'unrelated'].sort());
  });
});

describe('leases (a separate worker can claim later, paste#38)', () => {
  it('one claim per job; an expired lease fails the job; a lost lease stops renewals', async () => {
    fakeTools();
    const s = store();
    await filePaste(s, 'img00006');
    const a = new Converter(s, undefined, undefined, { workerId: 'worker-a', pollMs: 0 });
    a.stop();
    const j = await a.submit({ pasteId: 'img00006', source: '', to: 'jpeg', ownerId: 'u1' });
    const claimed = s.claimNextJob('worker-a', 1);
    expect(claimed).toMatchObject({ id: j.id, status: 'running', leaseOwner: 'worker-a' });
    expect(s.claimNextJob('worker-b', 60_000)).toBeNull();
    expect(s.renewJobLease(j.id, 'worker-b', 60_000)).toBe(false);
    await new Promise((r) => setTimeout(r, 5));
    const b = new Converter(s, undefined, undefined, { workerId: 'worker-b', pollMs: 0 });
    b.resume();
    await b.idle();
    b.stop();
    expect(s.getJob(j.id)).toMatchObject({ status: 'failed', error: 'the server restarted while it was converting; try again', leaseOwner: null });
    expect(s.renewJobLease(j.id, 'worker-a', 60_000)).toBe(false);
    expect(s.finishJob(j.id, 'worker-a', { status: 'done' })).toBe(false);
  });

  it('a lease that expired before any sweep can be neither renewed nor finished', async () => {
    fakeTools();
    const s = store();
    await filePaste(s, 'img00016');
    const a = new Converter(s, undefined, undefined, { workerId: 'worker-a', pollMs: 0 });
    a.stop();
    const j = await a.submit({ pasteId: 'img00016', source: '', to: 'jpeg', ownerId: 'u1' });
    expect(s.claimNextJob('worker-a', 1)).toMatchObject({ id: j.id, status: 'running' });
    await new Promise((r) => setTimeout(r, 5));
    // No failExpiredJobs has run: the row still says running, leased to worker-a.
    expect(s.getJob(j.id)).toMatchObject({ status: 'running', leaseOwner: 'worker-a' });
    expect(s.renewJobLease(j.id, 'worker-a', 60_000)).toBe(false);
    expect(s.finishJob(j.id, 'worker-a', { status: 'done', outName: 'x.jpg' })).toBe(false);
    expect(s.getJob(j.id)).toMatchObject({ status: 'running', outName: 'holiday.jpg' });
  });
});

describe('review fixes (MR !73)', () => {
  const settle = (p: Promise<void>, ms = 3000) =>
    Promise.race([p, new Promise<void>((_, rej) => setTimeout(() => rej(new Error('the worker is still busy')), ms))]);

  it('GIF → MP4 checks the memory budget against the probed size before encoding', async () => {
    const t = fakeTools();
    const s = store();
    await filePaste(s, 'gif00001', { filename: 'huge.gif', contentType: 'image/gif', bytes: 'GIF89a' });
    t.probe({ streams: [{ codec_type: 'video', width: 16_000, height: 16_000 }], format: { duration: '2' } });
    const conv = new Converter(s, undefined, () => 100e6);
    const j = await conv.submit({ pasteId: 'gif00001', source: '', to: 'mp4', ownerId: 'u1' });
    await conv.idle();
    expect(s.getJob(j.id)).toMatchObject({ status: 'failed' });
    expect(s.getJob(j.id)?.error).toMatch(/16000×16000 video needs about/);
    expect(fs.existsSync(path.join(fake, 'args'))).toBe(false); // ffmpeg never ran
    expect(s.listAttachments('gif00001')).toEqual([]);
  });

  it('two workers writing the same output name both keep their file', async () => {
    const t = fakeTools();
    const s = store();
    await filePaste(s, 'img00020');
    await s.addAttachmentStream('img00020', 'a.png', 'image/png', [Buffer.from('from-png')]);
    await s.addAttachmentStream('img00020', 'a.jpg', 'image/jpeg', [Buffer.from('from-jpg')]);
    t.slow(true);
    const a = new Converter(s, undefined, undefined, { workerId: 'worker-a', pollMs: 0 });
    const b = new Converter(s, undefined, undefined, { workerId: 'worker-b', pollMs: 0 });
    const j1 = await a.submit({ pasteId: 'img00020', source: 'a.png', to: 'webp', ownerId: 'u1' });
    const j2 = await a.submit({ pasteId: 'img00020', source: 'a.jpg', to: 'webp', ownerId: 'u1' });
    expect([j1.outName, j2.outName]).toEqual(['a.webp', 'a.webp']);
    await until(() => s.getJob(j1.id)?.status === 'running');
    b.kick();
    await until(() => s.getJob(j2.id)?.status === 'running' && fs.readdirSync(scratch).length === 2);
    t.slow(false);
    await Promise.all([a.idle(), b.idle()]);
    const d1 = s.getJob(j1.id)!;
    const d2 = s.getJob(j2.id)!;
    expect([d1.status, d2.status]).toEqual(['done', 'done']);
    expect([d1.outName, d2.outName].sort()).toEqual(['a-2.webp', 'a.webp']);
    expect(await readAttachment(s, 'img00020', d1.outName)).toBe('X-from-png');
    expect(await readAttachment(s, 'img00020', d2.outName)).toBe('X-from-jpg');
  });

  it('an upload that takes the output name first is not overwritten', async () => {
    fakeTools();
    const s = store();
    await filePaste(s, 'img00021');
    const orig = s.addAttachmentStream.bind(s);
    let raced = false;
    s.addAttachmentStream = async (...args: Parameters<Store['addAttachmentStream']>) => {
      if (!raced && args[1] === 'holiday.webp') {
        raced = true; // the owner's upload lands between the engine's name check and its insert
        await orig('img00021', 'holiday.webp', 'image/webp', [Buffer.from('mine')]);
      }
      return orig(...args);
    };
    const conv = new Converter(s);
    const j = await conv.submit({ pasteId: 'img00021', source: '', to: 'webp', ownerId: 'u1' });
    await conv.idle();
    expect(raced).toBe(true);
    expect(await readAttachment(s, 'img00021', 'holiday.webp')).toBe('mine');
    expect(s.getJob(j.id)).toMatchObject({ status: 'done', outName: 'holiday-2.webp' });
    expect(await readAttachment(s, 'img00021', 'holiday-2.webp')).toBe('X-png-bytes');
  });

  it('cleanup after a cancel during commit removes only the bytes the job committed', async () => {
    fakeTools();
    const s = store();
    await filePaste(s, 'img00022');
    const orig = s.addAttachmentStream.bind(s);
    let jobId = '';
    s.addAttachmentStream = async (...args: Parameters<Store['addAttachmentStream']>) => {
      const a = await orig(...args);
      if (args[1] === 'holiday.webp' && jobId) {
        s.cancelJob(jobId); // cancelled while the file went in…
        await orig('img00022', 'holiday.webp', 'image/webp', [Buffer.from('theirs')]); // …and the owner replaced it
        jobId = '';
      }
      return a;
    };
    const conv = new Converter(s);
    conv.stop();
    jobId = (await conv.submit({ pasteId: 'img00022', source: '', to: 'webp', ownerId: 'u1' })).id;
    const id = jobId;
    conv.resume();
    await conv.idle();
    expect(s.getJob(id)?.status).toBe('cancelled');
    expect(await readAttachment(s, 'img00022', 'holiday.webp')).toBe('theirs');
  });

  it('cancel interrupts a source that stalls while it is copied', async () => {
    fakeTools();
    const s = store();
    await filePaste(s, 'img00023');
    s.openPasteContent = async () => new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}) });
    const conv = new Converter(s);
    const j = await conv.submit({ pasteId: 'img00023', source: '', to: 'jpeg', ownerId: 'u1' });
    await until(() => s.getJob(j.id)?.status === 'running' && fs.readdirSync(scratch).length === 1);
    expect(conv.cancel(j.id)).toBe(true);
    await settle(conv.idle());
    expect(fs.readdirSync(scratch)).toEqual([]);
    expect(s.getJob(j.id)?.status).toBe('cancelled');
  });

  it('a job that never gets its source fails at its deadline', async () => {
    fakeTools();
    const s = store();
    await filePaste(s, 'img00024');
    s.openPasteContent = () => new Promise(() => {});
    const conv = new Converter(s, undefined, undefined, { deadlineMs: 100 });
    const j = await conv.submit({ pasteId: 'img00024', source: '', to: 'jpeg', ownerId: 'u1' });
    await settle(conv.idle());
    expect(s.getJob(j.id)).toMatchObject({ status: 'failed' });
    expect(s.getJob(j.id)?.error).toMatch(/took longer than/);
    expect(fs.readdirSync(scratch)).toEqual([]);
  });

  for (const sameKey of [false, true]) {
    it(`the cap and dedupe hold against another process (${sameKey ? 'same job' : 'tenth job'})`, async () => {
      fakeTools();
      const dir = tmp('paste-engine-store-');
      const s = Store.open(dir);
      cleanups.push(() => s.close());
      const other = new Database(path.join(dir, DB_FILENAME), { timeout: 0 });
      cleanups.push(() => other.close());
      await filePaste(s, 'img00025');
      for (let i = 0; i < 10; i++) await s.addAttachmentStream('img00025', `p${i}.png`, 'image/png', [Buffer.from(`p${i}`)]);
      const now = new Date();
      for (let i = 2; i < 10; i++) {
        const a = s.getAttachment('img00025', `p${i}.png`);
        s.putConversion({ pasteId: 'img00025', name: a.name, blobRef: a.blobRef, target: 'jpeg', sourceFormat: 'png', ownerId: 'u1', status: 'queued', progress: 0, outName: `p${i}.jpg`, createdAt: now, updatedAt: now });
      }
      const conv = new Converter(s);
      conv.stop();
      expect(s.countActiveJobs('u1')).toBe(8);
      await conv.submit({ pasteId: 'img00025', source: 'p1.png', to: 'jpeg', ownerId: 'u1' });
      expect(s.countActiveJobs('u1')).toBe(9);
      // The other process submits while this one is between counting and inserting.
      const p0 = s.getAttachment('img00025', sameKey ? 'p1.png' : 'p0.png');
      const count = s.countActiveJobs.bind(s);
      let otherErr: unknown = null;
      s.countActiveJobs = (owner: string) => {
        const n = count(owner);
        try {
          other.prepare(`INSERT INTO conversions (id, paste_id, name, blob_ref, target, owner_id, status, out_name, created_at, updated_at, queued_at)
            VALUES ('otherprocess0001', 'img00025', ?, ?, 'webp', 'u1', 'queued', 'x.webp', 0, 0, 0)`).run(p0.name, p0.blobRef);
        } catch (e) {
          otherErr = e;
        }
        return n;
      };
      const mine = await conv.submit({ pasteId: 'img00025', source: sameKey ? 'p1.png' : 'p0.png', to: 'webp', ownerId: 'u1' });
      s.countActiveJobs = count;
      expect(otherErr).toMatchObject({ code: 'SQLITE_BUSY' });
      expect(s.countActiveJobs('u1')).toBe(10);
      expect(s.getJob(mine.id)?.status).toBe('queued');
    });
  }

  it('the legacy request is exempt from the cap; {to:"h264"} is not', async () => {
    fakeTools();
    const s = store();
    await filePaste(s, 'vid00030', { kind: 'video', filename: 'clip.mov', contentType: 'video/quicktime' });
    await filePaste(s, 'img00030');
    for (let i = 0; i < QUEUE_CAP; i++) await s.addAttachmentStream('img00030', `p${i}.png`, 'image/png', [Buffer.from('x')]);
    const conv = new Converter(s, undefined, () => null);
    conv.stop();
    for (let i = 0; i < QUEUE_CAP; i++) await conv.submit({ pasteId: 'img00030', source: `p${i}.png`, to: 'jpeg', ownerId: 'u1' });
    expect(await refused(conv.submit({ pasteId: 'vid00030', source: '', to: 'h264', ownerId: 'u1' }))).toBe(429);
    expect(conv.request('vid00030', '', 'u1').status).toBe('queued');
    expect(s.countActiveJobs('u1')).toBe(QUEUE_CAP + 1);
  });

  it('the deadline covers the commit: a stalled upload neither holds the worker nor lands late', async () => {
    fakeTools();
    const mem = new MemoryObjectStore();
    const s = Store.open(tmp('paste-engine-store-'), { objects: mem });
    cleanups.push(() => s.close());
    await filePaste(s, 'img00026');
    const put = mem.put.bind(mem);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let signal: AbortSignal | undefined;
    let stalled = false;
    let landed = false;
    const isOutput = (key: string) => key.includes('/holiday.jpg.');
    // A store that stalls and then writes anyway, whatever the caller's signal says.
    mem.put = async (key: string, src: string, size: number, md5: string, sig?: AbortSignal) => {
      if (!isOutput(key)) return put(key, src, size, md5);
      stalled = true;
      signal = sig;
      const copy = path.join(tmp('paste-engine-put-'), 'body');
      fs.copyFileSync(src, copy);
      await gate;
      await put(key, copy, size, md5);
      landed = true;
    };
    const conv = new Converter(s, undefined, undefined, { deadlineMs: 600 });
    const j = await conv.submit({ pasteId: 'img00026', source: '', to: 'jpeg', ownerId: 'u1' });
    await settle(conv.idle());
    expect(stalled).toBe(true);
    expect(signal?.aborted).toBe(true); // the cancellation reached the upload
    expect(s.getJob(j.id)).toMatchObject({ status: 'failed' });
    expect(s.getJob(j.id)?.error).toMatch(/took longer than/);
    expect(fs.readdirSync(scratch)).toEqual([]);
    expect(s.listAttachments('img00026')).toEqual([]);
    release();
    await until(() => landed);
    await until(() => ![...mem.objects.keys()].some(isOutput));
    await new Promise((r) => setTimeout(r, 50));
    expect(s.getJob(j.id)).toMatchObject({ status: 'failed' });
    expect(s.listAttachments('img00026')).toEqual([]);
    expect([...mem.objects.keys()].filter(isOutput)).toEqual([]);
  });

  it('closes every output stream, also one whose name was taken before it was read', async () => {
    fakeTools();
    const s = store();
    await filePaste(s, 'img00027');
    const conv = new Converter(s);
    conv.stop();
    const j = await conv.submit({ pasteId: 'img00027', source: '', to: 'webp', ownerId: 'u1' });
    expect(j.outName).toBe('holiday.webp');
    await s.addAttachmentStream('img00027', 'holiday.webp', 'image/webp', [Buffer.from('mine')]); // taken meanwhile
    const spy = vi.spyOn(fs, 'createReadStream');
    cleanups.push(() => spy.mockRestore());
    conv.resume();
    await conv.idle();
    expect(s.getJob(j.id)).toMatchObject({ status: 'done', outName: 'holiday-2.webp' });
    const outs = spy.mock.results.map((r) => r.value as fs.ReadStream).filter((r) => String(r.path).endsWith(`${path.sep}out.webp`));
    expect(outs.length).toBe(2);
    expect(outs.map((r) => r.destroyed)).toEqual([true, true]);
  });

  it('removes the output when the job is cancelled just as its write commits', async () => {
    fakeTools();
    const s = store();
    await filePaste(s, 'img00030');
    const conv = new Converter(s);
    conv.stop();
    const j = await conv.submit({ pasteId: 'img00030', source: '', to: 'webp', ownerId: 'u1' });
    const add = s.addAttachmentStream.bind(s);
    const spy = vi.spyOn(s, 'addAttachmentStream').mockImplementation(async (...args) => {
      const added = await add(...args);
      conv.cancel(j.id);
      return added;
    });
    cleanups.push(() => spy.mockRestore());
    conv.resume();
    await conv.idle();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(s.listAttachments('img00030')).toEqual([]);
  });

  it('stops retrying NameTakenError after 20 retries and fails immediately on other errors', async () => {
    fakeTools();
    const s = store();
    await filePaste(s, 'img00028');
    await filePaste(s, 'img00029');
    const conv = new Converter(s);
    conv.stop();

    const jExhaust = await conv.submit({ pasteId: 'img00028', source: '', to: 'webp', ownerId: 'u1' });
    const addSpy = vi.spyOn(s, 'addAttachmentStream').mockRejectedValue(new NameTakenError('taken'));
    cleanups.push(() => addSpy.mockRestore());
    conv.resume();
    await conv.idle();
    expect(addSpy).toHaveBeenCalledTimes(21);
    expect(s.getJob(jExhaust.id)).toMatchObject({ status: 'failed' });

    conv.stop();
    addSpy.mockClear();
    addSpy.mockRejectedValue(new Error('disk full'));
    const jOther = await conv.submit({ pasteId: 'img00029', source: '', to: 'webp', ownerId: 'u1' });
    conv.resume();
    await conv.idle();
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(s.getJob(jOther.id)).toMatchObject({ status: 'failed', error: 'disk full' });
  });

  it('{to:"h264"} recreates a deleted copy; the legacy request still returns the done row', async () => {
    fakeTools();
    const s = store();
    await filePaste(s, 'vid00031', { kind: 'video', filename: 'clip.mov', contentType: 'video/quicktime' });
    const conv = new Converter(s, undefined, () => null);
    const first = conv.request('vid00031', '', 'u1');
    await conv.idle();
    await s.removeAttachment('vid00031', 'clip.h264.mp4');
    expect(conv.request('vid00031', '', 'u1')).toMatchObject({ id: first.id, status: 'done' });
    const again = await conv.submit({ pasteId: 'vid00031', source: '', to: 'h264', ownerId: 'u1' });
    expect(again.status).toBe('queued');
    await conv.idle();
    expect(s.getJob(again.id)).toMatchObject({ status: 'done', outName: 'clip.h264.mp4' });
    expect(s.listAttachments('vid00031').map((a) => a.name)).toEqual(['clip.h264.mp4']);
  });
});

function catchErr(f: () => void): unknown {
  try {
    f();
  } catch (e) {
    return e;
  }
  return null;
}

describe('REST: /api/convert/*', () => {
  const bob = ident('u2', 'bob');
  const carol = ident('u3', 'carol');

  it('formats are public; the job is the owner\'s; DELETE cancels once, then 409', async () => {
    fakeTools();
    newTestApp({ gitlabClientId: 'synthetic', gitlabClientSecret: 'synthetic' });
    const formats = await callPipeline('GET', '/api/convert/formats');
    expect(formats.status).toBe(200);
    const reg = await json<{ categories: { id: string; caps: object; timeoutSec: number; pairs: { from: string; to: string }[] }[] }>(formats);
    expect(reg.categories.map((c) => c.id)).toEqual(['image', 'audio', 'video']);
    expect((await callPipeline('GET', '/api/convert/queue')).status).toBe(401);
    expect((await callPipeline('GET', '/api/convert/jobs/abc')).status).toBe(401);

    const s = app().store;
    await filePaste(s, 'img00007');
    app().converter.stop();
    const posted = await call('POST', '/api/pastes/img00007/convert', jsonInit({ source: '', to: 'webp' }, ALICE_U1));
    expect(posted.status).toBe(202);
    const job = await json<{ id: string; state: string; position: number; pasteId: string; to: string; source: string }>(posted);
    expect(job).toMatchObject({ pasteId: 'img00007', source: '', to: 'webp', state: 'queued', position: 1 });
    expect((await call('POST', '/api/pastes/img00007/convert', jsonInit({ to: 'webp' }, bob))).status).toBe(403);
    expect((await call('POST', '/api/pastes/img00007/convert', jsonInit({ to: 'vp9' }, ALICE_U1))).status).toBe(415);
    const got = await call('GET', `/api/convert/jobs/${job.id}`, { identity: ALICE_U1 });
    expect(await json(got)).toMatchObject({ id: job.id, state: 'queued' });
    expect((await call('GET', `/api/convert/jobs/${job.id}`, { identity: bob })).status).toBe(404);
    expect((await call('DELETE', `/api/convert/jobs/${job.id}`, { identity: bob })).status).toBe(404);
    expect(await json(await call('DELETE', `/api/convert/jobs/${job.id}`, { identity: ALICE_U1 }))).toMatchObject({ state: 'cancelled' });
    expect((await call('DELETE', `/api/convert/jobs/${job.id}`, { identity: ALICE_U1 })).status).toBe(200);
    // An ended job cannot be cancelled.
    const again = await json<{ id: string }>(await call('POST', '/api/pastes/img00007/convert', jsonInit({ to: 'webp' }, ALICE_U1)));
    app().converter.resume();
    await app().converter.idle();
    expect(await json(await call('GET', `/api/convert/jobs/${again.id}`, { identity: ALICE_U1 }))).toMatchObject({ state: 'done', progress: 1, output: { name: 'holiday.webp' } });
    const ended = await call('DELETE', `/api/convert/jobs/${again.id}`, { identity: ALICE_U1 });
    expect(ended.status).toBe(409);
    expect(await json(ended)).toHaveProperty('error');
    // The legacy listing gains the engine's jobs. A retry takes the cancelled job's place (one
    // row per version and target, as paste#9 kept one per version).
    expect(await json(await call('GET', '/api/pastes/img00007/convert', { identity: ALICE_U1 }))).toMatchObject({ conversions: [], jobs: [{ id: again.id, state: 'done' }] });
    expect((await call('GET', `/api/convert/jobs/${job.id}`, { identity: ALICE_U1 })).status).toBe(404);
    void carol;
  });

  it('the queue hides file names and owners of pastes the viewer cannot read', async () => {
    fakeTools();
    newTestApp();
    const s = app().store;
    app().converter.stop();
    await filePaste(s, 'pub00001', { owner: 'u2', visibility: 'public', filename: 'public.png' });
    await filePaste(s, 'unl00001', { owner: 'u2', visibility: 'unlisted', filename: 'unlisted.png' });
    await filePaste(s, 'pri00001', { owner: 'u2', visibility: 'private', filename: 'private.png' });
    await filePaste(s, 'pwd00001', { owner: 'u2', visibility: 'public', filename: 'secret.png', passwordHash: 'scrypt$x' });
    await filePaste(s, 'own00001', { owner: 'u1', visibility: 'private', filename: 'mine.png' });
    const jobs: ConversionJob[] = [];
    for (const [id, who] of [['pub00001', 'u2'], ['unl00001', 'u2'], ['pri00001', 'u2'], ['pwd00001', 'u2'], ['own00001', 'u1']]) {
      jobs.push(await app().converter.submit({ pasteId: id, source: '', to: 'jpeg', ownerId: who }));
    }
    s.claimNextJob('elsewhere', 60_000);
    s.cancelJob(jobs[1].id);
    const q = await json<{ running: Record<string, unknown>; waiting: Record<string, unknown>[]; ended: Record<string, unknown>[] }>(
      await call('GET', '/api/convert/queue', { identity: ALICE_U1 }),
    );
    expect(q.running).toEqual({ from: 'png', to: 'jpeg', fileName: 'public.png', owner: 'bob', progress: 0, mine: false });
    expect(q.waiting).toEqual([
      { position: 1, from: 'png', to: 'jpeg', mine: false },
      { position: 2, from: 'png', to: 'jpeg', mine: false },
      { position: 3, from: 'png', to: 'jpeg', fileName: 'mine.png', owner: 'alice', mine: true, jobId: jobs[4].id },
    ]);
    expect(q.ended).toEqual([{ from: 'png', to: 'jpeg', endedState: 'cancelled', mine: false }]);
    // The paste owner sees their own files' names.
    const asBob = queueResp(s, 'u2');
    expect(asBob.waiting.map((r) => r.fileName)).toEqual(['private.png', 'secret.png', undefined]);
    expect(asBob.ended[0].fileName).toBe('unlisted.png');
  });
});

describe('MCP: convert, convert_status, convert_cancel', () => {
  const who = (userId: string, scopes: TokenScope[] = ['read', 'write']): Identity => ({
    userId, username: userId, email: '', name: '', avatarUrl: '', isAdmin: false, source: 'token', tokenScopes: scopes,
  });
  interface RpcToolResult {
    isError?: boolean;
    content: Array<{ text: string }>;
    structuredContent?: { id?: string; [k: string]: unknown };
  }
  async function rpc(m: McpServer, as: Identity, name: string, args: Record<string, unknown>): Promise<RpcToolResult> {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const res = await m.handle(new Request('http://test.local/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }), as);
    return ((await res.json()) as { result: RpcToolResult }).result;
  }

  it('queues, reports and cancels with the REST rules', async () => {
    fakeTools();
    const s = store();
    const converter = new Converter(s);
    converter.stop();
    const m = new McpServer({ store: s, publicUrl: 'http://test.local', maxBody: 1 << 20, issuer: 'https://gitlab.example.com', converter });
    await filePaste(s, 'img00008');
    const r = await rpc(m, who('u1'), 'convert', { id: 'img00008', to: 'png'.replace('png', 'webp') });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent).toMatchObject({ pasteId: 'img00008', to: 'webp', state: 'queued', position: 1 });
    const id = r.structuredContent!.id!;
    expect((await rpc(m, who('u2'), 'convert', { id: 'img00008', to: 'webp' })).isError).toBe(true);
    expect((await rpc(m, who('u1'), 'convert', { id: 'img00008', to: 'vp9' })).content[0].text).toMatch(/unsupported target/);
    expect((await rpc(m, who('u2'), 'convert_status', { job_id: id })).content[0].text).toBe('job not found');
    expect((await rpc(m, who('u1'), 'convert_status', { job_id: id })).structuredContent).toMatchObject({ id, state: 'queued' });
    expect((await rpc(m, who('u1', ['read']), 'convert_cancel', { job_id: id })).isError).toBe(true);
    expect((await rpc(m, who('u1'), 'convert_cancel', { job_id: id })).structuredContent).toMatchObject({ id, state: 'cancelled' });
  });
});

// The real thing, where ffmpeg is installed (not in CI's Node image).
const hasFfmpeg = (() => {
  try {
    const enc = execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' });
    return ['libx264', 'libmp3lame', 'libwebp', 'libopus'].every((e) => enc.includes(e));
  } catch {
    return false;
  }
})();

describe.skipIf(!hasFfmpeg)('real ffmpeg (#39-#41)', () => {
  beforeAll(() => {
    setConvertTools('ffmpeg', 'ffprobe');
    setFormatCapabilities(null);
  });
  afterAll(() => setFormatCapabilities(FULL_CAPS));
  const gen = (d: string, name: string, args: string[]) => {
    const f = path.join(d, name);
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, f]);
    return fs.readFileSync(f);
  };
  async function put(s: Store, id: string, kind: string, filename: string, contentType: string, bytes: Buffer) {
    const w = await s.writePasteBytes(id, kind as 'image', bytes);
    s.createPaste({ id, kind: kind as 'image', filename, contentType, size: w.size, blobRef: w.ref, storage: w.storage, visibility: 'unlisted', ownerId: 'u1', ownerName: 'alice', createdAt: new Date() });
  }
  const probe = (s: Store, id: string, name: string) => {
    const d = tmp('paste-real-probe-');
    const f = path.join(d, name);
    return readAttachmentBuf(s, id, name).then((b) => {
      fs.writeFileSync(f, b);
      return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,codec_type,width,height:format=duration,format_name', '-of', 'json', f], { encoding: 'utf8' }));
    });
  };

  it('converts PNG → JPEG/WebP, a GIF\'s first frame → PNG, audio → MP3/Opus/FLAC, a video\'s sound → AAC, GIF → MP4, MP4 → GIF (30 s, 480 px)', async () => {
    const d = tmp('paste-real-src-');
    const s = store();
    const conv = new Converter(s);
    await put(s, 'real0001', 'image', 'shot.png', 'image/png', gen(d, 'a.png', ['-f', 'lavfi', '-i', 'testsrc2=size=640x360', '-frames:v', '1']));
    await put(s, 'real0002', 'image', 'anim.gif', 'image/gif', gen(d, 'a.gif', ['-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=5:duration=1']));
    await put(s, 'real0003', 'file', 'tone.wav', 'audio/wav', gen(d, 'a.wav', ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2']));
    await put(s, 'real0004', 'video', 'long.mp4', 'video/mp4', gen(d, 'a.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=10:duration=12', '-f', 'lavfi', '-i', 'sine=duration=12', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest']));
    await put(s, 'real0005', 'video', 'toolong.mp4', 'video/mp4', gen(d, 'b.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=5:duration=40', '-c:v', 'libx264', '-preset', 'ultrafast']));
    const jobs: [string, string, string][] = [
      ['real0001', 'jpeg', 'shot.jpg'], ['real0001', 'webp', 'shot.webp'], ['real0002', 'png', 'anim.png'],
      ['real0003', 'mp3', 'tone.mp3'], ['real0003', 'opus', 'tone.opus'], ['real0003', 'flac', 'tone.flac'],
      ['real0004', 'aac', 'long.m4a'], ['real0002', 'mp4', 'anim.mp4'], ['real0004', 'gif', 'long.gif'],
    ];
    jobs.push(['real0005', 'gif', 'toolong.gif']);
    const ids = [];
    for (const [p, to] of jobs) ids.push((await conv.submit({ pasteId: p, source: '', to, ownerId: 'u1' })).id);
    await conv.idle();
    for (const id of ids.slice(0, -1)) expect(s.getJob(id), `${s.getJob(id)?.target} ${s.getJob(id)?.error}`).toMatchObject({ status: 'done' });
    // Over 30 s: refused once probed, nothing written.
    expect(s.getJob(ids.at(-1)!)).toMatchObject({ status: 'failed', error: 'MP4 → GIF takes up to 30 s' });
    expect(s.listAttachments('real0005')).toEqual([]);
    expect((await probe(s, 'real0001', 'shot.jpg')).streams[0]).toMatchObject({ codec_name: 'mjpeg', width: 640, height: 360 });
    expect((await probe(s, 'real0001', 'shot.webp')).streams[0]).toMatchObject({ codec_name: 'webp' });
    expect((await probe(s, 'real0002', 'anim.png')).streams[0]).toMatchObject({ codec_name: 'png', width: 160 });
    expect((await probe(s, 'real0003', 'tone.mp3')).streams[0].codec_name).toBe('mp3');
    expect((await probe(s, 'real0003', 'tone.opus')).streams[0].codec_name).toBe('opus');
    expect((await probe(s, 'real0003', 'tone.flac')).streams[0].codec_name).toBe('flac');
    const m4a = await probe(s, 'real0004', 'long.m4a');
    expect(m4a.streams).toEqual([expect.objectContaining({ codec_name: 'aac', codec_type: 'audio' })]);
    expect((await probe(s, 'real0002', 'anim.mp4')).streams[0]).toMatchObject({ codec_name: 'h264', width: 160, height: 120 });
    const gif = await probe(s, 'real0004', 'long.gif');
    expect(gif.streams[0]).toMatchObject({ codec_name: 'gif', width: 480, height: 270 });
    expect(Number(gif.format.duration)).toBeCloseTo(12, 0);
    const gifJob = s.getJob(ids[8])!;
    expect(gifJob.outMeta).toMatchObject({ width: 480, height: 270 });
    expect(s.getJob(ids[3])!.outMeta?.durationSec).toBeCloseTo(2, 0);
    // A file with no sound cannot become audio.
    const silent = await conv.submit({ pasteId: 'real0002', source: '', to: 'mp3', ownerId: 'u1' }).catch((e) => e);
    expect(statusOf(silent)).toBe(415);
    expect(fs.readdirSync(scratch)).toEqual([]);
  }, 180_000);

  it('rejects #EXTM3U HLS and ffconcat scripts with zero outbound HTTP requests', async () => {
    const hits: string[] = [];
    const srv = http.createServer((req, res) => {
      hits.push(req.url ?? '');
      res.writeHead(200);
      res.end('ssrf-hit');
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    try {
      const d = tmp('paste-ssrf-src-');
      const sibling = path.join(d, 'secret.mp4');
      fs.writeFileSync(
        sibling,
        gen(d, 'gen.mp4', [
          '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=5:duration=1',
          '-c:v', 'libx264', '-preset', 'ultrafast',
        ]),
      );
      const hlsPayload = Buffer.from([
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:10',
        '#EXTINF:10.0,',
        `http://127.0.0.1:${port}/ssrf.ts`,
        '#EXT-X-ENDLIST',
      ].join('\n'));
      const concatPayload = Buffer.from("ffconcat version 1.0\nfile 'secret.mp4'\n");
      const concatFile = path.join(d, 'evil.mp4');
      fs.writeFileSync(concatFile, concatPayload);
      const hlsFile = path.join(d, 'evil.m3u8');
      fs.writeFileSync(hlsFile, hlsPayload);

      // probeMedia must reject both without HTTP calls or leaking sibling streams.
      expect(await probeMedia(hlsFile)).toEqual({});
      expect(await probeMedia(concatFile)).toEqual({});

      // Converter running real ffmpeg on an #EXTM3U playlist disguised as .mp4 must fail safely.
      const s = store();
      const conv = new Converter(s);
      await put(s, 'ssrf0001', 'video', 'evil.mp4', 'video/mp4', hlsPayload);
      const h264Job = conv.request('ssrf0001', '', 'u1');
      const gifJob = await conv.submit({ pasteId: 'ssrf0001', source: '', to: 'gif', ownerId: 'u1' });
      await conv.idle();
      expect(s.getJob(h264Job.id)?.status).toBe('failed');
      expect(s.getJob(gifJob.id)?.status).toBe('failed');
      expect(s.listAttachments('ssrf0001')).toEqual([]);
      expect(hits).toEqual([]);
    } finally {
      srv.closeAllConnections();
      await new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve())));
    }
  }, 60_000);
});

async function readAttachmentBuf(s: Store, id: string, name: string): Promise<Buffer> {
  const { open } = s.openAttachmentContent(id, name);
  return Buffer.from(await new Response(await open()).arrayBuffer());
}

describe('conversion outputs have object keys of their own (MR !73 review round 3)', () => {
  const settle = <T>(p: Promise<T>, ms = 3000) =>
    Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('still waiting')), ms))]);
  const OUT = 'holiday.webp';
  const isOut = (key: string) => key.includes(`/${OUT}.`);
  /** What the engine writes: never replace a file, stop on the job's signal, an object of its own. */
  const writeOut = (s: Store, pasteId: string, bytes: string, signal: AbortSignal) =>
    s.addAttachmentStream(pasteId, OUT, 'image/webp', [Buffer.from(bytes)], { ifAbsent: true, signal, ownObject: true });

  /**
   * An object store whose output deletes wait for a gate, and whose next output put stores
   * the bytes and then aborts its caller (an attempt abandoned after its upload).
   */
  function gatedStore() {
    const mem = new MemoryObjectStore();
    const put = mem.put.bind(mem);
    const del = mem.delete.bind(mem);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let abandon: AbortController | null = null;
    const deletes: string[] = [];
    mem.put = async (key: string, src: string, size: number, md5: string, sig?: AbortSignal) => {
      await put(key, src, size, md5, sig);
      if (abandon && isOut(key)) {
        abandon.abort();
        abandon = null;
      }
    };
    mem.delete = async (key: string) => {
      if (isOut(key)) {
        deletes.push(key);
        await gate;
      }
      return del(key);
    };
    return { mem, release, deletes, abandonNext: (ac: AbortController) => (abandon = ac) };
  }

  it('a delete of an abandoned attempt never removes what another Store on the same DB committed', async () => {
    fakeTools();
    const dir = tmp('paste-engine-store-');
    const g = gatedStore();
    const a = Store.open(dir, { objects: g.mem });
    cleanups.push(() => a.close());
    const b = Store.open(dir, { objects: g.mem });
    cleanups.push(() => b.close());
    await filePaste(a, 'img00040');
    const ac = new AbortController();
    g.abandonNext(ac);
    const first = writeOut(a, 'img00040', 'X-png-bytes', ac.signal).then(() => 'committed', (e: Error) => e.name);
    await until(() => g.deletes.length >= 1); // worker A is deleting its upload…
    await writeOut(b, 'img00040', 'X-png-bytes', new AbortController().signal); // …while worker B commits the same bytes
    g.release();
    expect(await first).toBe('AbortError');
    await until(() => !g.mem.objects.has(g.deletes[0]));
    expect(await readAttachment(b, 'img00040', OUT)).toBe('X-png-bytes');
    expect(await readAttachment(a, 'img00040', OUT)).toBe('X-png-bytes');
  });

  it('a stalled delete of an earlier attempt does not hold a job past its deadline', async () => {
    fakeTools();
    const g = gatedStore();
    const s = Store.open(tmp('paste-engine-store-'), { objects: g.mem });
    cleanups.push(() => s.close());
    await filePaste(s, 'img00041');
    const conv = new Converter(s, undefined, undefined, { deadlineMs: 600 });
    conv.stop();
    const j = await conv.submit({ pasteId: 'img00041', source: '', to: 'webp', ownerId: 'u1' });
    expect(j.outName).toBe(OUT);
    // An earlier attempt with the very bytes the job will write was abandoned; its delete stalls.
    const ac = new AbortController();
    g.abandonNext(ac);
    const first = writeOut(s, 'img00041', 'X-png-bytes', ac.signal).then(() => 'committed', (e: Error) => e.name);
    await until(() => g.deletes.length >= 1);
    expect(await settle(first)).toBe('AbortError'); // the abandoned attempt doesn't wait for its delete either
    conv.resume();
    await settle(conv.idle());
    expect(s.getJob(j.id)).toMatchObject({ status: 'done', outName: OUT });
    g.release();
    await until(() => !g.mem.objects.has(g.deletes[0]));
    expect(await readAttachment(s, 'img00041', OUT)).toBe('X-png-bytes');
  });

  it('an S3 PUT that stored the bytes but never answered is deleted again', async () => {
    const objects = new Map<string, Buffer>();
    const deleted: string[] = [];
    const held: http.ServerResponse[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const key = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname.replace(/^\/bucket\//, ''));
        if (req.method === 'PUT') {
          objects.set(key, Buffer.concat(chunks));
          if (key.startsWith('attachments/')) held.push(res); // stored; the response never comes
          else res.writeHead(200, { ETag: '"0"' }).end();
        } else if (req.method === 'DELETE') {
          deleted.push(key);
          objects.delete(key);
          res.writeHead(204).end();
        } else res.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => {
      server.closeAllConnections();
      server.close();
    });
    const port = (server.address() as { port: number }).port;
    const s3 = new S3ObjectStore({ endpoint: `http://127.0.0.1:${port}`, region: 'us-east-1', bucket: 'bucket', accessKeyId: 'k', secretAccessKey: 's', forcePathStyle: true });
    const s = Store.open(tmp('paste-engine-store-'), { objects: s3 });
    cleanups.push(() => s.close());
    await filePaste(s, 'img00042');
    const err = await writeOut(s, 'img00042', 'X-png-bytes', AbortSignal.timeout(300)).then(() => null, (e: Error) => e);
    expect(err).not.toBeNull();
    const stored = [...objects.keys()].filter((k) => k.startsWith('attachments/'));
    expect(stored).toHaveLength(1);
    await until(() => deleted.includes(stored[0]), 3000);
    expect([...objects.keys()].filter((k) => k.startsWith('attachments/'))).toEqual([]);
    expect(s.listAttachments('img00042')).toEqual([]);
  });
});

