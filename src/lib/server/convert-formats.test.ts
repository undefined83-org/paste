import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { buildRegistry, detectCapabilities, findPair, knownTarget, NO_CAPS, parseCodecList, parseVersion, sourceFormatsOf, type FfmpegCaps } from './convert-formats';

const ENCODERS_8 = `Encoders:
 V..... = Video
 A..... = Audio
 .....D = Supports direct rendering method 1
 ------
 V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)
 V....D libaom-av1           libaom AV1 (codec av1)
 A....D aac                  AAC (Advanced Audio Coding)
`;
const MUXERS_51 = `File formats:
 D. = Demuxing supported
 .E = Muxing supported
 --
  E mp4             MP4 (MPEG-4 Part 14)
 D  mov,mp4,m4a,3gp,3g2,mj2 QuickTime / MOV
 DE gif             CompuServe Graphics Interchange Format (GIF)
`;

const set = (s: string) => new Set(s.split(' '));
/** An ffmpeg with everything the registry asks for. */
export const FULL_CAPS: FfmpegCaps = {
  version: [8, 1],
  encoders: set('mjpeg png libwebp libaom-av1 libmp3lame aac libopus flac pcm_s16le libx264 gif'),
  decoders: set('png mjpeg webp gif libdav1d hevc'),
  muxers: set('image2 webp avif mp3 ipod ogg flac wav mp4 gif'),
  demuxers: set('mov,mp4,m4a,3gp,3g2,mj2'),
  avifRoundTrip: true,
};
const pairs = (caps: FfmpegCaps, cat: string) => buildRegistry(caps).categories.find((c) => c.id === cat)!.pairs.map((p) => `${p.from}>${p.to}`);

describe('reading what ffmpeg reports', () => {
  it('parses codec and format lists after the legend, including comma names', () => {
    expect([...parseCodecList(ENCODERS_8)]).toEqual(['libx264', 'libaom-av1', 'aac']);
    expect([...parseCodecList(MUXERS_51)]).toEqual(['mp4', 'mov', 'm4a', '3gp', '3g2', 'mj2', 'gif']);
    expect(parseCodecList('').size).toBe(0);
  });

  it('parses release, distro and git versions', () => {
    expect(parseVersion('ffmpeg version 8.0.1 Copyright (c) 2000-2025')).toEqual([8, 0]);
    expect(parseVersion('ffmpeg version 5.1.6-0+deb12u1 Copyright')).toEqual([5, 1]);
    expect(parseVersion('ffmpeg version n7.1 Copyright')).toEqual([7, 1]);
    expect(parseVersion('ffmpeg version N-117000-gabc Copyright')).toEqual([99, 0]);
    expect(parseVersion('not ffmpeg')).toBeNull();
  });
});

describe('the registry (#39-#41)', () => {
  it('offers every pair a full ffmpeg can do, with the briefed caps and timeouts', () => {
    const reg = buildRegistry(FULL_CAPS);
    expect(reg.categories.map((c) => [c.id, c.caps, c.timeoutSec])).toEqual([
      ['image', { maxBytes: 50 * 2 ** 20, maxPixels: 100_000_000 }, 120],
      ['audio', { maxBytes: 500 * 2 ** 20, maxSeconds: 10_800 }, 1200],
      ['video', { maxBytes: 400 * 2 ** 20 }, 3600],
    ]);
    const image = pairs(FULL_CAPS, 'image');
    expect(image).toContain('png>jpeg');
    expect(image).toContain('gif>webp');
    expect(image).toContain('heic>jpeg');
    expect(image).toContain('avif>png');
    expect(image).toContain('jpeg>avif');
    expect(image).not.toContain('png>png');
    expect(image.some((p) => p.endsWith('>gif'))).toBe(false);
    expect(pairs(FULL_CAPS, 'audio')).toEqual(['mp3', 'aac', 'opus', 'flac', 'wav'].flatMap((t) => [`audio>${t}`, `video>${t}`]));
    expect(pairs(FULL_CAPS, 'video')).toEqual(['video>h264', 'gif>mp4', 'mp4>gif']);
    const gif = reg.categories[2].pairs.find((p) => p.to === 'gif')!;
    expect(gif).toMatchObject({ caps: { maxSeconds: 30, maxWidth: 480 }, predict: { kind: 'bitrate', kbps: 2500 }, lossy: true });
    expect(reg.categories[0].pairs.find((p) => p.from === 'gif' && p.to === 'png')!.options).toEqual({ frame: 'first' });
    expect(reg.categories[1].pairs.find((p) => p.to === 'mp3')!.predict).toEqual({ kind: 'bitrate', kbps: 192 });
    for (const c of reg.categories) for (const p of c.pairs) expect(Object.keys(p)).toEqual(expect.arrayContaining(['from', 'to', 'label', 'ext', 'lossy', 'options', 'predict']));
  });

  it('drops HEIC before ffmpeg 8.1 and AVIF when the round trip fails; no VP9/AV1 video', () => {
    const old = pairs({ ...FULL_CAPS, version: [5, 1] }, 'image');
    expect(old.some((p) => p.startsWith('heic>'))).toBe(false);
    // 7.1 and 8.0 read the tiles but convert only one of them.
    for (const version of [[7, 1], [8, 0]] as [number, number][])
      expect(pairs({ ...FULL_CAPS, version }, 'image').some((p) => p.startsWith('heic>'))).toBe(false);
    const noAvif = pairs({ ...FULL_CAPS, avifRoundTrip: false }, 'image');
    expect(noAvif.some((p) => p.includes('avif'))).toBe(false);
    expect(pairs({ ...FULL_CAPS, encoders: set('mjpeg png') }, 'audio')).toEqual([]);
    expect(buildRegistry(NO_CAPS).categories.every((c) => c.pairs.length === 0)).toBe(true);
    const targets = buildRegistry(FULL_CAPS).categories.flatMap((c) => c.pairs.map((p) => p.to));
    expect(targets).not.toContain('vp9');
    expect(targets).not.toContain('av1');
  });

  it('matches a file to a pair by its content type', () => {
    const reg = buildRegistry(FULL_CAPS);
    expect(sourceFormatsOf('video/mp4')).toEqual(['mp4', 'video']);
    expect(sourceFormatsOf('image/gif')).toEqual(['gif']);
    expect(findPair(reg, 'image/gif', 'mp4')).toMatchObject({ category: { id: 'video' }, pair: { from: 'gif', to: 'mp4' } });
    expect(findPair(reg, 'video/webm', 'mp3')).toMatchObject({ category: { id: 'audio' }, pair: { from: 'video' } });
    expect(findPair(reg, 'audio/x-wav; charset=binary', 'flac')).toMatchObject({ pair: { from: 'audio' } });
    expect(findPair(reg, 'video/webm', 'gif')).toBeNull(); // only MP4/MOV → GIF
    expect(findPair(reg, 'text/plain', 'png')).toBeNull();
    expect(knownTarget(reg, 'png')).toBe(true);
    expect(knownTarget(reg, 'vp9')).toBe(false);
  });
});

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-hide_banner', '-version']);
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasFfmpeg)('the installed ffmpeg', () => {
  it('reports at least PNG and JPEG, and the version it prints', async () => {
    const caps = await detectCapabilities('ffmpeg');
    expect(caps.version).not.toBeNull();
    expect(caps.encoders.has('png')).toBe(true);
    expect(pairs(caps, 'image')).toContain('jpeg>png');
  }, 60_000);

  it('a missing binary offers nothing', async () => {
    const caps = await detectCapabilities('/nonexistent/ffmpeg');
    expect(buildRegistry(caps).categories.every((c) => c.pairs.length === 0)).toBe(true);
  });
});
