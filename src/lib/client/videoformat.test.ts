// paste#9: the create form's in-browser format check. Built boxes always run; files made by a
// real ffmpeg check it against the server's ffprobe verdict where ffmpeg is installed.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { mayNotPlayEverywhere, sniffVideo, type ReadAt } from './videoformat';
import { factsFrom, mayNotPlayEverywhere as serverVerdict, probeFile } from '#lib/server/media.ts';

function box(type: string, ...payload: Uint8Array[]): Uint8Array {
  const len = 8 + payload.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  new DataView(out.buffer).setUint32(0, len);
  out.set(new TextEncoder().encode(type), 4);
  let o = 8;
  for (const p of payload) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
const bytes = (...n: number[]) => Uint8Array.from(n);
const zeros = (n: number) => new Uint8Array(n);

/** A file: ftyp, then moov (or mdat first, moov last, as a camera writes it). */
function mp4(entry: Uint8Array, moovLast = false): Uint8Array {
  const stsd = box('stsd', zeros(4), bytes(0, 0, 0, 1), entry);
  const moov = box('moov', box('trak', box('mdia', box('minf', box('stbl', stsd)))));
  const parts = moovLast ? [box('ftyp', zeros(8)), box('mdat', zeros(100)), moov] : [box('ftyp', zeros(8)), moov, box('mdat', zeros(100))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
const visual = (type: string, config: Uint8Array) => box(type, zeros(78), config);
const reader = (b: Uint8Array): ReadAt => async (o, n) => b.subarray(o, o + n);

// hvcC: version, profile (Main 10 = 2), compat (4), constraints (6), level, … bitDepthLumaMinus8 at 18.
const hvcC = (profile: number, depthMinus8: number) => box('hvcC', bytes(1, profile, ...zeros(4), ...zeros(6), 120, 0xf0, 0, 0xfc, 0xfd, 0xf8 | depthMinus8, 0xf8 | depthMinus8, 0, 0, 0x0f, 0));
// avcC: version, profile_idc, compat, level, lengthSize, 0 SPS, 0 PPS, chroma, depth-8 (luma), depth-8 (chroma).
const avcC = (profileIdc: number, depthMinus8 = 0) => box('avcC', bytes(1, profileIdc, 0, 40, 0xff, 0xe0, 0, 0xfc | 1, 0xf8 | depthMinus8, 0xf8 | depthMinus8, 0));
// av1C: marker/version, profile+level, tier/high_bitdepth/twelve_bit/…
const av1C = (high: boolean) => box('av1C', bytes(0x81, 0x08, high ? 0x4c : 0x0c, 0));

describe('sniffVideo on built boxes', () => {
  it.each([
    ['HEVC Main 10', visual('hvc1', hvcC(2, 2)), { codec: 'hevc', bitDepth: 10 }, 'HEVC 10-bit'],
    ['HEVC Main 8-bit (hev1)', visual('hev1', hvcC(1, 0)), { codec: 'hevc', bitDepth: 8 }, 'HEVC'],
    ['H.264 High', visual('avc1', avcC(100)), { codec: 'h264', bitDepth: 8, profileIdc: 100 }, null],
    ['H.264 High 10', visual('avc1', avcC(110, 2)), { codec: 'h264', bitDepth: 10 }, 'H.264 10-bit'],
    ['H.264 High 4:2:2 8-bit', visual('avc1', avcC(122, 0)), { codec: 'h264', profileIdc: 122 }, 'H.264 High 4:2:2'],
    ['AV1 10-bit', visual('av01', av1C(true)), { codec: 'av1', bitDepth: 10 }, 'AV1 10-bit'],
    ['AV1 8-bit', visual('av01', av1C(false)), { codec: 'av1', bitDepth: 8 }, 'AV1'],
  ])('%s', async (_n, entry, want, label) => {
    for (const last of [false, true]) {
      const file = mp4(entry, last);
      const v = await sniffVideo(reader(file), file.length);
      expect(v).toMatchObject(want);
      expect(mayNotPlayEverywhere(v)).toBe(label);
    }
  });

  it('answers null for what it cannot read', async () => {
    const junk = bytes(...new TextEncoder().encode('not a video at all, just text'));
    expect(await sniffVideo(reader(junk), junk.length)).toBeNull();
    const audioOnly = mp4(box('mp4a', zeros(28)));
    expect(await sniffVideo(reader(audioOnly), audioOnly.length)).toBeNull();
    const truncated = mp4(visual('hvc1', hvcC(2, 2))).subarray(0, 40);
    expect(await sniffVideo(reader(truncated), truncated.length)).toBeNull();
    expect(mayNotPlayEverywhere(null)).toBeNull();
  });

  it('agrees with the server\'s verdict for the same facts', () => {
    const cases = [
      [{ codec: 'hevc', bitDepth: 10 }, { videoCodec: 'hevc', bitDepth: 10 }],
      [{ codec: 'hevc', bitDepth: 8 }, { videoCodec: 'hevc', bitDepth: 8 }],
      [{ codec: 'h264', bitDepth: 8, profileIdc: 100 }, { videoCodec: 'h264', bitDepth: 8, profile: 'High' }],
      [{ codec: 'h264', bitDepth: 10, profileIdc: 110 }, { videoCodec: 'h264', bitDepth: 10, profile: 'High 10' }],
      [{ codec: 'av1', bitDepth: 8 }, { videoCodec: 'av1', bitDepth: 8 }],
      [{ codec: 'vp9', bitDepth: 10 }, { videoCodec: 'vp9', bitDepth: 10 }],
      [{ codec: 'vp9', bitDepth: 8 }, { videoCodec: 'vp9', bitDepth: 8 }],
    ] as const;
    for (const [client, server] of cases) expect(mayNotPlayEverywhere({ ...client })).toBe(serverVerdict({ ...server }));
    expect(factsFrom).toBeTypeOf('function');
  });
});

const hasFfmpeg = (() => {
  try {
    return execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).includes('libx265');
  } catch {
    return false;
  }
})();

describe.skipIf(!hasFfmpeg)('sniffVideo on files a real ffmpeg wrote', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-sniff-'));
  const make = (name: string, args: string[]) => {
    const f = path.join(dir, name);
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=10:duration=0.5', ...args, f]);
    return f;
  };
  it.each([
    ['hevc10.mp4', ['-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1', '-x265-params', 'log-level=error']],
    ['hevc8.mov', ['-c:v', 'libx265', '-pix_fmt', 'yuv420p', '-x265-params', 'log-level=error']],
    ['h264.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p']],
    ['h264-faststart.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart']],
    ['h264-422.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv422p']],
  ])('%s: same verdict as ffprobe on the server', async (name, args) => {
    const f = make(name, args);
    const b = new Uint8Array(fs.readFileSync(f));
    const v = await sniffVideo(reader(b), b.length);
    const facts = await probeFile(f);
    expect(v?.codec).toBe(facts?.videoCodec);
    expect(mayNotPlayEverywhere(v)).toBe(serverVerdict(facts));
  });
});
