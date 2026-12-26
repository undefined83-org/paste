// The conversion engine's format registry (paste#37; the format sets of #39 images, #40 audio
// and #41 video). Built from what the installed ffmpeg reports at startup -- its encoders,
// decoders and muxers -- so only pairs it can actually do are offered: Debian Bookworm's
// ffmpeg 5.1 and a laptop's ffmpeg 8 offer different lists. `buildRegistry` is pure; tests give
// it capabilities directly.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type CategoryId = 'image' | 'audio' | 'video';

export interface Caps {
  maxBytes: number;
  maxPixels?: number;
  maxSeconds?: number;
}

/** How the UI predicts the output's size before converting. */
export interface Predict {
  /** 'browser-encode': encode in the browser and measure; 'bitrate': kbps × duration. */
  kind: 'browser-encode' | 'bitrate';
  kbps?: number;
}

/** One conversion the server offers, as GET /api/convert/formats lists it. */
export interface Pair {
  from: string;
  to: string;
  label: string;
  /** The output file's extension, without the dot. */
  ext: string;
  /** The output's content type. */
  mime: string;
  lossy: boolean;
  /** Content types this `from` covers ('audio/*' = any audio). */
  accept: string[];
  /** The encoder settings the job runs with, for the UI to show. */
  options: Record<string, number | string | boolean>;
  predict: Predict;
  /** Limits on top of the category's (MP4 → GIF: at most 30 s). */
  caps?: { maxSeconds?: number; maxWidth?: number };
}

export interface Category {
  id: CategoryId;
  caps: Caps;
  timeoutSec: number;
  pairs: Pair[];
}

export interface Registry {
  categories: Category[];
}

/** What an ffmpeg build can do. */
export interface FfmpegCaps {
  /** [major, minor]; null = unknown. A git build ("N-…") counts as new. */
  version: [number, number] | null;
  encoders: Set<string>;
  decoders: Set<string>;
  muxers: Set<string>;
  demuxers: Set<string>;
  /** Encoding an AVIF still and reading it back worked (null = not tried). */
  avifRoundTrip?: boolean | null;
}

const MIB = 2 ** 20;
export const IMAGE_CAPS: Caps = { maxBytes: 50 * MIB, maxPixels: 100_000_000 };
export const AUDIO_CAPS: Caps = { maxBytes: 500 * MIB, maxSeconds: 3 * 3600 };
/** The video sources are uploads, which are at most 400 MiB by default (MAX_UPLOAD_MB). */
export const VIDEO_CAPS: Caps = { maxBytes: 400 * MIB };
export const TIMEOUT_SEC: Record<CategoryId, number> = { image: 120, audio: 20 * 60, video: 60 * 60 };
/** MP4 → GIF stays short and small: a GIF's size grows with every frame and pixel. */
export const GIF_MAX_SECONDS = 30;
export const GIF_MAX_WIDTH = 480;
export const GIF_FPS = 12;

const IMAGE_SOURCES: { id: string; label: string; accept: string[]; decoders: string[][]; demuxer?: string }[] = [
  { id: 'png', label: 'PNG', accept: ['image/png'], decoders: [['png']] },
  { id: 'jpeg', label: 'JPEG', accept: ['image/jpeg'], decoders: [['mjpeg']] },
  { id: 'webp', label: 'WebP', accept: ['image/webp'], decoders: [['webp']] },
  { id: 'gif', label: 'GIF', accept: ['image/gif'], decoders: [['gif']] },
];
const AVIF_DECODERS = ['libdav1d', 'av1', 'libaom-av1'];

interface ImageTarget {
  id: string;
  label: string;
  ext: string;
  mime: string;
  lossy: boolean;
  options: Record<string, number | string | boolean>;
}
const IMAGE_TARGETS: ImageTarget[] = [
  { id: 'jpeg', label: 'JPEG', ext: 'jpg', mime: 'image/jpeg', lossy: true, options: { quality: 85 } },
  { id: 'png', label: 'PNG', ext: 'png', mime: 'image/png', lossy: false, options: {} },
  { id: 'webp', label: 'WebP', ext: 'webp', mime: 'image/webp', lossy: true, options: { quality: 80 } },
];
const AVIF_TARGET: ImageTarget = { id: 'avif', label: 'AVIF', ext: 'avif', mime: 'image/avif', lossy: true, options: { crf: 32 } };

interface AudioTarget {
  id: string;
  label: string;
  ext: string;
  mime: string;
  lossy: boolean;
  encoder: string;
  muxer: string;
  options: Record<string, number | string | boolean>;
  kbps: number;
}
const AUDIO_TARGETS: AudioTarget[] = [
  { id: 'mp3', label: 'MP3', ext: 'mp3', mime: 'audio/mpeg', lossy: true, encoder: 'libmp3lame', muxer: 'mp3', options: { bitrateKbps: 192 }, kbps: 192 },
  { id: 'aac', label: 'AAC', ext: 'm4a', mime: 'audio/mp4', lossy: true, encoder: 'aac', muxer: 'ipod', options: { bitrateKbps: 160 }, kbps: 160 },
  { id: 'opus', label: 'Opus', ext: 'opus', mime: 'audio/ogg', lossy: true, encoder: 'libopus', muxer: 'ogg', options: { bitrateKbps: 128 }, kbps: 128 },
  // Lossless: no set bitrate. About 60 % of CD-quality PCM, which is what music compresses to.
  { id: 'flac', label: 'FLAC', ext: 'flac', mime: 'audio/flac', lossy: false, encoder: 'flac', muxer: 'flac', options: { compressionLevel: 5 }, kbps: 900 },
  // 16-bit PCM at 44.1 kHz stereo; the source's rate and channels are kept, so this is the usual case.
  { id: 'wav', label: 'WAV', ext: 'wav', mime: 'audio/wav', lossy: false, encoder: 'pcm_s16le', muxer: 'wav', options: { sampleFormat: 's16' }, kbps: 1411 },
];

const MP4_ACCEPT = ['video/mp4', 'video/quicktime', 'video/x-m4v'];

const has = (set: Set<string>, ...names: string[]) => names.some((n) => set.has(n));

/** The AVIF still encoder this ffmpeg has, if any. */
export function avifEncoder(caps: FfmpegCaps): string | null {
  if (caps.avifRoundTrip === false) return null;
  for (const e of ['libaom-av1', 'libsvtav1']) if (caps.encoders.has(e)) return e;
  return null;
}

/**
 * HEIC tile grids (what phones write): libavformat exposes the tiles from 7.1, but the ffmpeg
 * command line stitches them into one picture only from 8.1. Before that a conversion returns
 * a single tile, so HEIC is offered on 8.1 and later only.
 */
export function readsHeic(caps: FfmpegCaps): boolean {
  if (!caps.decoders.has('hevc') || !has(caps.demuxers, 'mov', 'mov,mp4,m4a,3gp,3g2,mj2')) return false;
  if (!caps.version) return false;
  const [maj, min] = caps.version;
  return maj > 8 || (maj === 8 && min >= 1);
}

function readsAvif(caps: FfmpegCaps): boolean {
  return has(caps.decoders, ...AVIF_DECODERS) && has(caps.demuxers, 'mov', 'mov,mp4,m4a,3gp,3g2,mj2') && caps.avifRoundTrip !== false;
}

/** The pairs this ffmpeg can do. */
export function buildRegistry(caps: FfmpegCaps): Registry {
  // ---- #39 images ----
  const sources = IMAGE_SOURCES.filter((s) => s.decoders.every((alts) => has(caps.decoders, ...alts)));
  if (readsAvif(caps)) sources.push({ id: 'avif', label: 'AVIF', accept: ['image/avif'], decoders: [] });
  if (readsHeic(caps)) sources.push({ id: 'heic', label: 'HEIC', accept: ['image/heic', 'image/heif'], decoders: [] });
  const imageTargets = IMAGE_TARGETS.filter((t) =>
    t.id === 'jpeg' ? caps.encoders.has('mjpeg') && caps.muxers.has('image2')
    : t.id === 'png' ? caps.encoders.has('png') && caps.muxers.has('image2')
    : caps.encoders.has('libwebp') && caps.muxers.has('webp'),
  );
  if (avifEncoder(caps) && caps.muxers.has('avif') && caps.avifRoundTrip !== false) imageTargets.push(AVIF_TARGET);
  const image: Pair[] = [];
  for (const s of sources) {
    for (const t of imageTargets) {
      if (s.id === t.id) continue;
      image.push({
        from: s.id, to: t.id, label: `${s.label} → ${t.label}`, ext: t.ext, mime: t.mime, lossy: t.lossy, accept: s.accept,
        options: s.id === 'gif' ? { ...t.options, frame: 'first' } : { ...t.options }, predict: { kind: 'browser-encode' },
      });
    }
  }

  // ---- #40 audio — decodable audio, and a video's sound ----
  const audio: Pair[] = [];
  for (const t of AUDIO_TARGETS) {
    if (!caps.encoders.has(t.encoder) || !caps.muxers.has(t.muxer)) continue;
    for (const from of [
      { id: 'audio', label: 'Audio', accept: ['audio/*'] },
      { id: 'video', label: 'Video sound', accept: ['video/*'] },
    ]) {
      audio.push({
        from: from.id, to: t.id, label: `${from.label} → ${t.label}`, ext: t.ext, mime: t.mime, lossy: t.lossy, accept: from.accept,
        options: { ...t.options }, predict: { kind: 'bitrate', kbps: t.kbps },
      });
    }
  }

  // ---- #41 video: the paste#9 H.264 copy, GIF → MP4, short MP4 → GIF ----
  const video: Pair[] = [];
  const x264 = caps.encoders.has('libx264') && caps.muxers.has('mp4');
  if (x264 && caps.encoders.has('aac')) {
    video.push({
      from: 'video', to: 'h264', label: 'Video → H.264 MP4', ext: 'mp4', mime: 'video/mp4', lossy: true, accept: ['video/*'],
      options: { crf: 22, maxSide: 1920, audioKbps: 160 }, predict: { kind: 'bitrate', kbps: 2500 },
    });
  }
  if (x264 && caps.decoders.has('gif')) {
    video.push({
      from: 'gif', to: 'mp4', label: 'GIF → MP4', ext: 'mp4', mime: 'video/mp4', lossy: true, accept: ['image/gif'],
      options: { crf: 23, maxrateKbps: 1500 }, predict: { kind: 'bitrate', kbps: 1500 },
    });
  }
  if (caps.encoders.has('gif') && caps.muxers.has('gif')) {
    video.push({
      from: 'mp4', to: 'gif', label: 'MP4 → GIF', ext: 'gif', mime: 'image/gif', lossy: true, accept: MP4_ACCEPT,
      options: { fps: GIF_FPS, maxWidth: GIF_MAX_WIDTH, loop: true }, predict: { kind: 'bitrate', kbps: 2500 },
      caps: { maxSeconds: GIF_MAX_SECONDS, maxWidth: GIF_MAX_WIDTH },
    });
  }

  return {
    categories: [
      { id: 'image', caps: { ...IMAGE_CAPS }, timeoutSec: TIMEOUT_SEC.image, pairs: image },
      { id: 'audio', caps: { ...AUDIO_CAPS }, timeoutSec: TIMEOUT_SEC.audio, pairs: audio },
      { id: 'video', caps: { ...VIDEO_CAPS }, timeoutSec: TIMEOUT_SEC.video, pairs: video },
    ],
  };
}

/** The source format ids a file of this content type can be converted as. */
export function sourceFormatsOf(contentType: string): string[] {
  const ct = contentType.split(';')[0].trim().toLowerCase();
  const out: string[] = [];
  for (const s of IMAGE_SOURCES) if (s.accept.includes(ct)) out.push(s.id);
  if (ct === 'image/avif') out.push('avif');
  if (ct === 'image/heic' || ct === 'image/heif') out.push('heic');
  if (MP4_ACCEPT.includes(ct)) out.push('mp4');
  if (ct.startsWith('video/')) out.push('video');
  if (ct.startsWith('audio/')) out.push('audio');
  return out;
}

/** The pair converting this content type to `to`, with its category; null = not offered. */
export function findPair(reg: Registry, contentType: string, to: string): { category: Category; pair: Pair } | null {
  const froms = sourceFormatsOf(contentType);
  for (const category of reg.categories) {
    for (const pair of category.pairs) if (pair.to === to && froms.includes(pair.from)) return { category, pair };
  }
  return null;
}

/** Is `to` a target the registry knows at all (for 415 vs 400)? */
export function knownTarget(reg: Registry, to: string): boolean {
  return reg.categories.some((c) => c.pairs.some((p) => p.to === to));
}

// ---- reading ffmpeg ----

/** Names from `ffmpeg -encoders` / `-decoders` / `-muxers` / `-demuxers` output. */
export function parseCodecList(out: string): Set<string> {
  const names = new Set<string>();
  let body = false;
  for (const line of out.split('\n')) {
    if (!body) {
      // The legend ends with a dashes line (" ------" or " --").
      if (/^\s*-{2,}\s*$/.test(line)) body = true;
      continue;
    }
    // " V....D libx264  …" (codecs), " DE mp4  …" / "  E avif  …" (formats).
    const m = /^\s*[A-Z.]{1,6}\s+(\S+)\s/.exec(line + ' ');
    if (!m) continue;
    for (const n of m[1].split(',')) if (n) names.add(n);
  }
  return names;
}

/** "ffmpeg version 5.1.6-0+deb12u1 …" -> [5, 1]; "n7.1" -> [7, 1]; a git build "N-…" -> [99, 0]. */
export function parseVersion(out: string): [number, number] | null {
  const m = /ffmpeg version (\S+)/.exec(out);
  if (!m) return null;
  const v = m[1];
  if (/^N-/.test(v) || /^git/.test(v)) return [99, 0];
  const n = /^n?(\d+)\.(\d+)/.exec(v) ?? /^n?(\d+)/.exec(v);
  if (!n) return null;
  return [Number(n[1]), Number(n[2] ?? 0)];
}

function run(bin: string, args: string[], timeout = 15_000): Promise<string> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout, maxBuffer: 8 * MIB, killSignal: 'SIGKILL' }, (err, out) => resolve(err ? '' : String(out)));
  });
}

/** Encodes a 16×16 AVIF still and reads it back: an encoder listed is not always one that works. */
async function avifWorks(ffmpeg: string, caps: FfmpegCaps): Promise<boolean> {
  const enc = avifEncoder({ ...caps, avifRoundTrip: null });
  if (!enc || !caps.muxers.has('avif') || !has(caps.decoders, ...AVIF_DECODERS)) return false;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-avif-probe-'));
  try {
    const out = path.join(dir, 'p.avif');
    const encArgs = enc === 'libaom-av1' ? ['-c:v', enc, '-still-picture', '1', '-crf', '32', '-cpu-used', '8'] : ['-c:v', enc, '-crf', '40', '-preset', '12'];
    await run(ffmpeg, ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=16x16:rate=1:duration=1', '-frames:v', '1', ...encArgs, '-pix_fmt', 'yuv420p', '-f', 'avif', out], 30_000);
    if (!fs.existsSync(out) || fs.statSync(out).size === 0) return false;
    const back = path.join(dir, 'p.png');
    await run(ffmpeg, ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-i', out, '-frames:v', '1', '-f', 'image2', '-update', '1', back], 30_000);
    return fs.existsSync(back) && fs.statSync(back).size > 0;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Asks the installed ffmpeg what it can do. No ffmpeg = no capabilities. */
export async function detectCapabilities(ffmpeg: string): Promise<FfmpegCaps> {
  const [version, encoders, decoders, muxers, demuxers] = await Promise.all([
    run(ffmpeg, ['-hide_banner', '-version']).then((o) => (o ? o : run(ffmpeg, ['-version']))),
    run(ffmpeg, ['-hide_banner', '-encoders']),
    run(ffmpeg, ['-hide_banner', '-decoders']),
    run(ffmpeg, ['-hide_banner', '-muxers']),
    run(ffmpeg, ['-hide_banner', '-demuxers']),
  ]);
  const caps: FfmpegCaps = {
    version: parseVersion(version),
    encoders: parseCodecList(encoders),
    decoders: parseCodecList(decoders),
    muxers: parseCodecList(muxers),
    demuxers: parseCodecList(demuxers),
    avifRoundTrip: null,
  };
  caps.avifRoundTrip = await avifWorks(ffmpeg, caps).catch(() => false);
  return caps;
}

/** No ffmpeg: nothing is offered. */
export const NO_CAPS: FfmpegCaps = { version: null, encoders: new Set(), decoders: new Set(), muxers: new Set(), demuxers: new Set(), avifRoundTrip: false };
