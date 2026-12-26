// The conversion engine (paste#37), grown from paste#9's H.264 copies (operator 2026-10-10: the
// copy is attached next to the original and both stay downloadable; the original is never
// replaced). A job converts one version of a file to one target format from the registry
// (convert-formats.ts): images (#39), audio (#40), video (#41) and the H.264 copy, whose ffmpeg
// arguments are paste#9's, unchanged.
//
// Jobs live in the `conversions` table. A worker claims the oldest queued job with a lease it
// renews while ffmpeg runs, so a separate worker process sharing the database can claim jobs too
// (paste#38); a job whose lease ran out (its worker died) fails rather than running again. One
// job runs at a time per worker, at low CPU priority, with ffmpeg on a copy of the source in a
// per-job temporary directory that is removed on every exit path, and swept on start. The
// output goes in as an ordinary attachment (probed like any upload) only when ffmpeg succeeded
// and the job was not cancelled meanwhile.
import type * as api from '#lib/api/convert-schema.ts';
import { quiet, type Log } from './logging';
import pRetry from 'p-retry';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { CONVERT_OUTPUT_MAX_DEFAULT, readConvertScratchDir, readFfmpegPath, readFfprobePath } from './config';
import {
  AUDIO_FORMAT_WHITELIST,
  FFMPEG_PROTOCOL_WHITELIST,
  FFPROBE_PROTOCOL_WHITELIST,
  IMAGE_FORMAT_WHITELIST,
  MEDIA_FORMAT_WHITELIST,
  VIDEO_FORMAT_WHITELIST,
  mayNotPlayEverywhere,
  runFfprobe,
  type MediaFacts,
} from './media';
import {
  KIND_VIDEO,
  NameTakenError,
  NotFoundError,
  newJobId,
  validateAttachmentName,
  type Conversion,
  type ConversionJob,
  type Attachment,
  type ConversionOutMeta,
  type QueueEntry,
  type Store,
} from './storage';
import {
  GIF_FPS,
  GIF_MAX_WIDTH,
  NO_CAPS,
  avifEncoder,
  buildRegistry,
  detectCapabilities,
  findPair,
  knownTarget,
  type Category,
  type FfmpegCaps,
  type Pair,
  type Registry,
} from './convert-formats';

let ffmpegPath = readFfmpegPath();
let ffprobePath = readFfprobePath();
/** For tests. */
export function setConvertTools(ffmpeg: string, ffprobe = ffprobePath): void {
  ffmpegPath = ffmpeg;
  ffprobePath = ffprobe;
  registry = null;
}

let registry: { caps: Promise<FfmpegCaps>; promise: Promise<Registry> } | null = null;
let avifEnc: string | null = null;
/**
 * The format registry, built once from what the installed ffmpeg reports. Tests pass
 * capabilities (null = ask ffmpeg again).
 */
export function setFormatCapabilities(caps: FfmpegCaps | null): void {
  registry = caps ? { caps: Promise.resolve(caps), promise: Promise.resolve(buildRegistry(caps)) } : null;
  avifEnc = caps ? avifEncoder(caps) : null;
}
function detected(): NonNullable<typeof registry> {
  if (!registry) {
    const caps = detectCapabilities(ffmpegPath).catch(() => NO_CAPS);
    const promise = caps.then((c) => {
      avifEnc = avifEncoder(c);
      return buildRegistry(c);
    });
    registry = { caps, promise };
  }
  return registry;
}
export function formatRegistry(): Promise<Registry> {
  return detected().promise;
}
/** What the installed ffmpeg reports (asked once), as the registry was built from it. */
export function formatCapabilities(): Promise<FfmpegCaps> {
  return detected().caps;
}

/** Capabilities as a worker publishes them in the database (paste#38). */
export function capsToJSON(c: FfmpegCaps): string {
  const list = (x: Set<string>) => [...x].sort();
  return JSON.stringify({
    version: c.version, encoders: list(c.encoders), decoders: list(c.decoders), muxers: list(c.muxers), demuxers: list(c.demuxers),
    avifRoundTrip: c.avifRoundTrip ?? null,
  });
}
/** The inverse of capsToJSON; anything unreadable is "no ffmpeg". */
export function capsFromJSON(s: string): FfmpegCaps {
  try {
    const o = JSON.parse(s) as Record<string, unknown>;
    const set = (v: unknown) => new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    const v = o.version;
    return {
      version: Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === 'number') ? [v[0], v[1]] : null,
      encoders: set(o.encoders), decoders: set(o.decoders), muxers: set(o.muxers), demuxers: set(o.demuxers),
      avifRoundTrip: typeof o.avifRoundTrip === 'boolean' ? o.avifRoundTrip : null,
    };
  } catch {
    return NO_CAPS;
  }
}

/** What submit says in worker mode while no worker is up (503). */
export const WORKER_OFFLINE = 'conversions are paused: the conversion worker is not running; try again in a minute';

/**
 * For a web process that runs no jobs (CONVERT_MODE=worker): the formats and the memory budget
 * the worker container published, so the web never starts ffmpeg, not even to ask what it can
 * do. Only a worker seen in the last minute counts (Store.latestWorker). With none up nothing
 * is offered, new format conversions are refused with WORKER_OFFLINE (503), and the memory
 * check is skipped (the worker checks again anyway). Jobs already queued stay queued.
 */
export function publishedByWorker(store: Store): { formats: () => Promise<Registry>; budget: () => number | null; unavailable: () => string } {
  let cached: { caps: string; reg: Registry } | null = null;
  const latest = () => {
    try {
      return store.latestWorker();
    } catch {
      return null;
    }
  };
  return {
    formats: async () => {
      const caps = latest()?.caps ?? '';
      if (!cached || cached.caps !== caps) cached = { caps, reg: buildRegistry(caps ? capsFromJSON(caps) : NO_CAPS) };
      return cached.reg;
    },
    budget: () => latest()?.memoryBudget ?? null,
    unavailable: () => (latest() ? '' : WORKER_OFFLINE),
  };
}

/** An H.264 conversion never runs longer than this; other jobs use their category's timeout. */
const TIMEOUT_MS = 60 * 60_000;
/** Jobs one user may have queued or running at once. */
export const QUEUE_CAP = 10;
/** A whole job (copy in, ffmpeg, copy out) may take this much longer than its ffmpeg timeout. */
const JOB_SLACK_MS = 10 * 60_000;
/** How long a claim holds without a heartbeat; renewed every quarter of it. */
export const LEASE_MS = 2 * 60_000;
/** Ended jobs the queue view keeps showing. */
export const ENDED_WINDOW_MS = 10 * 60_000;
let lastQueuedAt = 0;
/** Queue order is queued_at: strictly increasing here, so two jobs in one millisecond keep theirs. */
function nextQueuedAt(): number {
  lastQueuedAt = Math.max(Date.now(), lastQueuedAt + 1);
  return lastQueuedAt;
}
/** ffmpeg's encoder threads: the web server shares the CPU. */
const THREADS = '2';

export class ConvertError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** One video version that can be converted. */
export interface Source {
  /** '' = the paste's own bytes. */
  name: string;
  ref: string;
  /** What the copy is named after. */
  stem: string;
  facts: MediaFacts | null;
  open(): Promise<ReadableStream<Uint8Array>>;
}

/** The paste's own video (name '') or a video attachment; throws NotFoundError or ConvertError. */
export function sourceOf(store: Store, pasteId: string, name: string): Source {
  if (name === '') {
    const p = store.getPaste(pasteId);
    if (p.kind !== KIND_VIDEO) throw new ConvertError('this paste is not a video', 400);
    return { name, ref: p.blobRef, stem: stemOf(p.filename) || p.id.toLowerCase(), facts: store.getMedia(p.id, '', p.blobRef), open: () => store.openPasteContent(p) };
  }
  const { attachment: a, open } = store.openAttachmentContent(pasteId, name);
  if (!a.contentType.startsWith('video/')) throw new ConvertError(`${name} is not a video`, 400);
  return { name, ref: a.blobRef, stem: stemOf(name) || 'video', facts: store.getMedia(pasteId, name, a.blobRef), open: () => open() };
}

/** "Launch Demo (final).MOV" -> "launch-demo-final": the attachment-name alphabet, no extension. */
export function stemOf(filename: string): string {
  const base = filename.replace(/\.[A-Za-z0-9]{1,5}$/, '');
  return base.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[^a-z0-9]+|[-._]+$/g, '').slice(0, 80);
}

/** `<stem>.h264.mp4`, or `<stem>.h264-2.mp4`… when another file already has the name. */
export function outNameFor(store: Store, pasteId: string, stem: string): string {
  const taken = new Set(store.listAttachments(pasteId).map((a) => a.name));
  for (let i = 1; i < 1000; i++) {
    const n = `${stem}.h264${i > 1 ? `-${i}` : ''}.mp4`;
    if (validateAttachmentName(n)) break;
    if (!taken.has(n)) return n;
  }
  return `video-${Date.now().toString(36)}.h264.mp4`;
}

/**
 * ffmpeg's arguments: the first video and audio streams, H.264 High 8-bit 4:2:0 (what every
 * browser decodes) and AAC, faststart so playback starts before the download ends, at most
 * 1920 on the long side (larger H.264 levels are what older devices can't play, and the
 * encoder's memory grows with the picture). Rotation is applied by ffmpeg's autorotate.
 * `toneMap` turns HDR (PQ or HLG) into SDR BT.709 first, so a phone's HDR clip doesn't come
 * out grey. Single-threaded decoding and filtering keep memory down: the server shares it.
 */
export function h264Args(input: string, output: string, toneMap: boolean): string[] {
  const fit = "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2";
  const vf = toneMap
    ? `zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,${fit},format=yuv420p`
    : `${fit},format=yuv420p`;
  return [
    '-hide_banner', '-nostdin', '-y', '-threads', '1',
    '-protocol_whitelist', FFMPEG_PROTOCOL_WHITELIST,
    '-format_whitelist', VIDEO_FORMAT_WHITELIST,
    '-i', input,
    '-map', '0:v:0', '-map', '0:a:0?',
    '-filter_threads', '1', '-vf', vf,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-x264-params', `threads=${THREADS}:lookahead-threads=1:rc-lookahead=10`,
    '-c:a', 'aac', '-b:a', '160k',
    '-movflags', '+faststart',
    '-progress', 'pipe:1', '-nostats',
    output,
  ];
}

/**
 * What ffmpeg needs, about, for a source of this size: measured with these arguments on 10-bit
 * HEVC (1080p: 283 MB peak, 2160p: 447 MB), the decoder's frames growing with the picture.
 */
export function ffmpegMemory(width: number, height: number): number {
  return 230e6 + 26 * width * height;
}

/**
 * The memory a conversion may use without risking the server: the container's limit (cgroup v2
 * or v1) minus what this process holds and a margin. null = no limit found (a laptop).
 */
export function memoryBudget(read: (f: string) => string = (f) => fs.readFileSync(f, 'utf8')): number | null {
  for (const f of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    let raw: string;
    try {
      raw = read(f).trim();
    } catch {
      continue;
    }
    const limit = Number(raw);
    if (raw === 'max' || !Number.isFinite(limit) || limit >= 2 ** 60) return null;
    return limit - process.memoryUsage().rss - 64 * 2 ** 20;
  }
  return null;
}

/** Refuses a video this server can't convert without running out of memory. */
function checkMemory(f: { width?: number; height?: number } | null | undefined, budget: number | null): void {
  if (budget === null || !f?.width || !f?.height) return;
  const need = ffmpegMemory(f.width, f.height);
  if (need > budget) {
    const mb = (n: number) => `${Math.round(n / 1e6)} MB`;
    throw new ConvertError(`a ${f.width}×${f.height} video needs about ${mb(need)} to convert, and this server has ${mb(Math.max(0, budget))} to spare`, 507);
  }
}

/**
 * The first video stream's transfer function, e.g. smpte2084 (PQ) or arib-std-b67 (HLG).
 * `signal` kills ffprobe at once and rejects (a cancel or a shutdown must not wait for it).
 */
function transferOf(file: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('cancelled'));
    runFfprobe(
      ffprobePath,
      [
        '-v', 'error',
        '-protocol_whitelist', FFPROBE_PROTOCOL_WHITELIST,
        '-format_whitelist', VIDEO_FORMAT_WHITELIST,
        '-select_streams', 'v:0',
        '-show_entries', 'stream=color_transfer',
        '-of', 'csv=p=0',
        '--', file,
      ],
      { timeout: 15_000 },
      signal,
      (err, out) => (signal?.aborted ? reject(new Error('cancelled')) : resolve(err ? '' : out.trim())),
    );
  });
}

/** Options for one ffmpeg run. */
export interface RunOpts {
  /** Kill ffmpeg after this long (default: an hour, the H.264 copy's limit). */
  timeoutMs?: number;
  /** Abort = kill ffmpeg now (a cancel). */
  signal?: AbortSignal;
  /** With `maxOutputBytes`: the file ffmpeg writes, watched while it runs. */
  output?: string;
  /** Kill ffmpeg and fail once `output` grows past this (CONVERT_OUTPUT_MAX_BYTES). */
  maxOutputBytes?: number;
}

/** 2147483648 → "2 GiB", for messages. */
export function bytesText(n: number): string {
  for (const [u, k] of [['GiB', 1024 ** 3], ['MiB', 1024 ** 2], ['KiB', 1024]] as const) {
    if (n >= k) return `${Math.round((n / k) * 10) / 10} ${u}`;
  }
  return `${n} bytes`;
}

/** How often runFfmpeg checks the output's size. */
const OUTPUT_WATCH_MS = 100;

/** Runs ffmpeg; `onProgress` gets 0-100 when the duration is known. Rejects with ffmpeg's last words. */
export function runFfmpeg(args: string[], durationSec: number | undefined, onProgress: (pct: number) => void, opts: RunOpts = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(new Error('cancelled'));
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      if (child.pid) os.setPriority(child.pid, 10);
    } catch {
      /* not allowed here: run at normal priority */
    }
    let tail = '';
    let buf = '';
    let why = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
        if (m && durationSec && durationSec > 0) onProgress(Math.min(99, (Number(m[1]) / 1e6 / durationSec) * 100));
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => {
      tail = (tail + d).slice(-2000);
    });
    const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
    const timer = setTimeout(() => {
      why = `took longer than ${Math.round(timeoutMs / 60_000) || 1} min, stopped`;
      child.kill('SIGKILL');
    }, timeoutMs);
    const onAbort = () => {
      why = 'cancelled';
      child.kill('SIGKILL');
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    // The output's size, checked while ffmpeg writes and once more when it ends: past the cap
    // the job fails before its scratch volume fills (an emptyDir over its sizeLimit evicts the
    // whole pod). Registry jobs also pass -fs, so ffmpeg itself stops just past it.
    const max = opts.maxOutputBytes;
    const tooBig = () => {
      if (!max || !opts.output) return false;
      try {
        return fs.statSync(opts.output).size > max;
      } catch {
        return false;
      }
    };
    const overMsg = () => `the converted file would be larger than ${bytesText(max!)}, the most this server writes; stopped`;
    const watch = max && opts.output
      ? setInterval(() => {
          if (!why && tooBig()) {
            why = overMsg();
            child.kill('SIGKILL');
          }
        }, OUTPUT_WATCH_MS)
      : null;
    const done = () => {
      clearTimeout(timer);
      if (watch) clearInterval(watch);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    child.on('error', (e) => {
      done();
      reject(e);
    });
    child.on('close', (code, signal) => {
      done();
      if (!why && tooBig()) why = overMsg();
      if (code === 0 && !why) resolve();
      else if (why) reject(new Error(why));
      else reject(new Error(signal ? `ffmpeg stopped (${signal})` : lastLine(tail) || `ffmpeg exited ${code}`));
    });
  });
}

const lastLine = (s: string) => s.trim().split('\n').filter(Boolean).at(-1)?.slice(0, 300) ?? '';


// ---- ffmpeg arguments per target (#39-#41) ----

const HEAD = [
  '-hide_banner', '-nostdin', '-y', '-threads', '1',
  '-protocol_whitelist', FFMPEG_PROTOCOL_WHITELIST,
];
const TAIL = ['-progress', 'pipe:1', '-nostats'];

/**
 * An image: the first frame (a GIF's or an animated WebP's), no metadata. No -map, so ffmpeg
 * picks the main picture itself -- for a HEIC on ffmpeg 8.1+ that is the stitched tile grid
 * (readsHeic keeps HEIC off before 8.1, where only one tile comes out).
 */
export function imageArgs(to: string, input: string, output: string, options: Record<string, unknown> = {}, avif = 'libaom-av1'): string[] {
  const enc: Record<string, string[]> = {
    // mjpeg's -q:v is 2 (best) to 31; JPEG quality 85 is about 4.
    jpeg: ['-c:v', 'mjpeg', '-q:v', String(jpegQ(Number(options.quality ?? 85))), '-pix_fmt', 'yuvj420p', '-f', 'image2', '-update', '1'],
    png: ['-c:v', 'png', '-f', 'image2', '-update', '1'],
    webp: ['-c:v', 'libwebp', '-quality', String(options.quality ?? 80), '-lossless', '0', '-f', 'webp'],
    avif:
      avif === 'libsvtav1'
        ? ['-c:v', 'libsvtav1', '-crf', String(options.crf ?? 32), '-preset', '8', '-pix_fmt', 'yuv420p', '-f', 'avif']
        : ['-c:v', 'libaom-av1', '-still-picture', '1', '-crf', String(options.crf ?? 32), '-cpu-used', '6', '-pix_fmt', 'yuv420p', '-f', 'avif'],
  };
  if (!enc[to]) throw new ConvertError(`unsupported image target: ${to}`, 415);
  return [
    ...HEAD, '-format_whitelist', IMAGE_FORMAT_WHITELIST, '-i', input,
    '-an', '-sn', '-dn', '-map_metadata', '-1', '-frames:v', '1',
    ...enc[to], ...TAIL, output,
  ];
}

/** JPEG quality (1-100) to mjpeg's qscale (2-31). */
export function jpegQ(quality: number): number {
  return Math.max(2, Math.min(31, Math.round(2 + ((100 - quality) / 100) * 29 * 0.5)));
}

/** The first audio stream, video dropped (a video's sound is #40's "audio from video"). */
export function audioArgs(to: string, input: string, output: string, options: Record<string, unknown> = {}): string[] {
  const kbps = `${Number(options.bitrateKbps ?? 0)}k`;
  const enc: Record<string, string[]> = {
    mp3: ['-c:a', 'libmp3lame', '-b:a', kbps, '-f', 'mp3'],
    aac: ['-c:a', 'aac', '-b:a', kbps, '-movflags', '+faststart', '-f', 'ipod'],
    opus: ['-c:a', 'libopus', '-b:a', kbps, '-f', 'ogg'],
    flac: ['-c:a', 'flac', '-compression_level', String(options.compressionLevel ?? 5), '-f', 'flac'],
    wav: ['-c:a', 'pcm_s16le', '-f', 'wav'],
  };
  if (!enc[to]) throw new ConvertError(`unsupported audio target: ${to}`, 415);
  return [
    ...HEAD, '-format_whitelist', AUDIO_FORMAT_WHITELIST, '-i', input,
    '-map', '0:a:0', '-vn', '-sn', '-dn', ...enc[to], ...TAIL, output,
  ];
}

/** GIF → MP4: H.264 that every browser plays, even dimensions, no sound (a GIF has none). */
export function gifToMp4Args(input: string, output: string, options: Record<string, unknown> = {}): string[] {
  const maxrate = Number(options.maxrateKbps ?? 1500);
  return [
    ...HEAD, '-format_whitelist', 'gif', '-i', input, '-map', '0:v:0', '-an',
    '-filter_threads', '1', '-vf', "scale='trunc(iw/2)*2':'trunc(ih/2)*2',format=yuv420p",
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(options.crf ?? 23), '-maxrate', `${maxrate}k`, '-bufsize', `${maxrate * 2}k`,
    '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-x264-params', `threads=${THREADS}:lookahead-threads=1:rc-lookahead=10`,
    '-movflags', '+faststart', '-f', 'mp4', ...TAIL, output,
  ];
}

/** MP4 → GIF: at most 30 s (the input is cut there too), 480 px on the long side, 12 fps, one palette. */
export function mp4ToGifArgs(input: string, output: string, options: Record<string, unknown> = {}): string[] {
  const w = Number(options.maxWidth ?? GIF_MAX_WIDTH);
  const fps = Number(options.fps ?? GIF_FPS);
  const vf =
    `[0:v:0]fps=${fps},scale='min(${w},iw)':'min(${w},ih)':force_original_aspect_ratio=decrease:flags=lanczos,split[a][b];` +
    '[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5[gif]';
  return [
    ...HEAD, '-format_whitelist', VIDEO_FORMAT_WHITELIST, '-t', '30', '-i', input,
    '-filter_threads', '1', '-filter_complex', vf, '-map', '[gif]', '-an',
    '-loop', options.loop === false ? '-1' : '0', '-f', 'gif', ...TAIL, output,
  ];
}

/** The argument vector for a job other than the H.264 copy. */
export function jobArgs(cat: Category, pair: Pair, input: string, output: string, options: Record<string, unknown>): string[] {
  if (cat.id === 'image') return imageArgs(pair.to, input, output, options, avifEnc ?? 'libaom-av1');
  if (cat.id === 'audio') return audioArgs(pair.to, input, output, options);
  if (pair.to === 'mp4') return gifToMp4Args(input, output, options);
  if (pair.to === 'gif') return mp4ToGifArgs(input, output, options);
  throw new ConvertError(`unsupported conversion: ${pair.from} to ${pair.to}`, 415);
}

// ---- probing ----

/** What ffprobe says about a file; {} when it can't tell (an unknown never refuses). */
export interface Probed {
  width?: number;
  height?: number;
  durationSec?: number;
  hasAudio?: boolean;
  hasVideo?: boolean;
}

/** `signal` (the job's) kills ffprobe at once and rejects: a cancel or a shutdown never waits for it. */
export function probeMedia(file: string, signal?: AbortSignal): Promise<Probed> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('cancelled'));
    runFfprobe(
      ffprobePath,
      [
        '-v', 'error',
        '-protocol_whitelist', FFPROBE_PROTOCOL_WHITELIST,
        '-format_whitelist', MEDIA_FORMAT_WHITELIST,
        '-show_entries', 'stream=codec_type,width,height:format=duration',
        '-of', 'json',
        '--', file,
      ],
      { timeout: 30_000, maxBuffer: 4 * 2 ** 20 },
      signal,
      (err, out) => {
        if (signal?.aborted) return reject(new Error('cancelled'));
        if (err) return resolve({});
        try {
          const j = JSON.parse(out) as { streams?: { codec_type?: string; width?: number; height?: number }[]; format?: { duration?: string } };
          const v = j.streams?.find((st) => st.codec_type === 'video');
          const d = Number(j.format?.duration);
          const r: Probed = { hasAudio: !!j.streams?.some((st) => st.codec_type === 'audio'), hasVideo: !!v };
          if (v?.width && v?.height) Object.assign(r, { width: v.width, height: v.height });
          if (Number.isFinite(d) && d > 0) r.durationSec = d;
          resolve(r);
        } catch {
          resolve({});
        }
      },
    );
  });
}

// ---- sources and limits ----

/** Any file of a paste, for the engine: the paste's own (name '') or an attachment. */
export interface FileSource {
  name: string;
  ref: string;
  stem: string;
  contentType: string;
  size: number;
  facts: MediaFacts | null;
  open(): Promise<ReadableStream<Uint8Array>>;
}

export function fileSourceOf(store: Store, pasteId: string, name: string): FileSource {
  if (name === '') {
    const p = store.getPaste(pasteId);
    return {
      name, ref: p.blobRef, stem: stemOf(p.filename) || p.id.toLowerCase(), contentType: p.contentType, size: p.size,
      facts: store.getMedia(p.id, '', p.blobRef), open: () => store.openPasteContent(p),
    };
  }
  const { attachment: a, open } = store.openAttachmentContent(pasteId, name);
  return {
    name, ref: a.blobRef, stem: stemOf(name) || 'file', contentType: a.contentType, size: a.size,
    facts: store.getMedia(pasteId, name, a.blobRef), open: () => open(),
  };
}

const MB = (n: number) => `${Math.round(n / 2 ** 20)} MB`;

/** Refuses a source over its category's (or pair's) caps; unknown dimensions pass. 413. */
export function checkCaps(cat: Category, pair: Pair, f: { size?: number; width?: number; height?: number; durationSec?: number }): void {
  if (f.size !== undefined && f.size > cat.caps.maxBytes) throw new ConvertError(`${cat.id} conversions take files up to ${MB(cat.caps.maxBytes)}`, 413);
  if (cat.caps.maxPixels && f.width && f.height && f.width * f.height > cat.caps.maxPixels) {
    throw new ConvertError(`${cat.id} conversions take pictures up to ${Math.round(cat.caps.maxPixels / 1e6)} megapixels`, 413);
  }
  const maxSec = pair.caps?.maxSeconds ?? cat.caps.maxSeconds;
  if (maxSec && f.durationSec && f.durationSec > maxSec + 0.5) {
    throw new ConvertError(`${pair.label} takes up to ${maxSec >= 3600 ? `${maxSec / 3600} h` : `${maxSec} s`}`, 413);
  }
}

/** `<stem>.<ext>`, or `<stem>-2.<ext>`… when another file already has the name. */
export function outNameForExt(store: Store, pasteId: string, stem: string, ext: string, extra: string[] = []): string {
  const taken = new Set([...store.listAttachments(pasteId).map((a) => a.name), ...extra]);
  for (let i = 1; i < 1000; i++) {
    const n = `${stem}${i > 1 ? `-${i}` : ''}.${ext}`;
    if (validateAttachmentName(n)) break;
    if (!taken.has(n)) return n;
  }
  return `file-${Date.now().toString(36)}.${ext}`;
}

// ---- the per-job scratch directory ----

/** Where jobs keep their temporary files: one `job-<pid>-<id>-*` directory each. */
export function scratchRoot(): string {
  return readConvertScratchDir();
}
/** Directories a job in this process is using right now: the sweep leaves them. */
const activeDirs = new Set<string>();

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Removes what jobs left behind: directories of dead processes, and this process's own that no
 * job is using (a crash mid-job, then a restart with the same pid in a container). Returns
 * what it removed.
 */
export function sweepScratch(root = scratchRoot()): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const e of entries) {
    const m = /^job-(\d+)-/.exec(e);
    if (!m) continue;
    const dir = path.join(root, e);
    const pid = Number(m[1]);
    if (activeDirs.has(dir) || (pid !== process.pid && pidAlive(pid))) continue;
    fs.rmSync(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  return removed;
}

// ---- the engine ----

export interface ConverterOpts {
  /** This worker's name in leases; default host:pid:random. */
  workerId?: string;
  leaseMs?: number;
  /** How often an idle worker looks for jobs another process queued (0 = only when asked). */
  pollMs?: number;
  /** Fail a job that runs longer than this (default: its ffmpeg timeout + 10 min). */
  deadlineMs?: number;
  /**
   * false = queue, cancel and report only; never claim or run a job, so never start ffmpeg
   * (the web process under CONVERT_MODE=worker, paste#38). Default true.
   */
  runJobs?: boolean;
  /** Where the format registry comes from (default: this machine's ffmpeg). */
  formats?: () => Promise<Registry>;
  /** How often a running job checks it was not cancelled by another process (default 1 s). */
  cancelPollMs?: number;
  /** The largest output one job may write (default CONVERT_OUTPUT_MAX_DEFAULT, 2 GiB). */
  maxOutputBytes?: number;
  /**
   * Why new format conversions can't be queued now ('' = they can): the web process under
   * CONVERT_MODE=worker when no worker is up. submit refuses with 503; queued jobs stay.
   */
  unavailable?: () => string;
}

/** Rejects once `signal` aborts; a stream that opens after that is cancelled. */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('cancelled'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          void (v as { cancel?: () => Promise<void> })?.cancel?.().catch(() => {
            // Stream opened after abort; cancellation is best-effort.
          });
        }
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/** Copies a source into the scratch file; a cancel or the deadline stops it, open or mid-copy. */
async function copySource(open: () => Promise<ReadableStream<Uint8Array>>, file: string, signal: AbortSignal): Promise<void> {
  const stream = await abortable(open(), signal);
  await pipeline(Readable.fromWeb(stream as unknown as NodeReadableStream<Uint8Array>), fs.createWriteStream(file), { signal });
}

/** Whether a done job's output is still there. */
const outputThere = (store: Store, j: ConversionJob) => j.status === 'done' && store.listAttachments(j.pasteId).some((a) => a.name === j.outName);

/** How `request` is asked: paste#9's {name} (no options) or the engine's {to:'h264'}. */
export interface RequestOpts {
  /** The engine's request: counts against the cap, and makes a deleted copy again. */
  engine?: boolean;
  /** More refusals (the category's caps), checked in the transaction after the cap. */
  check?: () => void;
}

/** A new job, as POST /api/pastes/{id}/convert {source, to} and the MCP `convert` tool ask. */
export interface SubmitReq {
  pasteId: string;
  /** '' = the paste's own file, else an attachment's name. */
  source: string;
  to: string;
  /** Who asks; counts against their cap. */
  ownerId: string;
}

/** The conversion queue: jobs in the database, one at a time per worker, in queue order. */
export class Converter {
  private busy = false;
  private waiters: (() => void)[] = [];
  private current: { id: string; abort: AbortController } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** Shutting down: a job stopped now goes back in the queue rather than ending. */
  private releasing = false;
  readonly workerId: string;
  /** Whether this process claims and runs jobs (false = it only queues them). */
  readonly runsJobs: boolean;
  private readonly leaseMs: number;
  private readonly pollMs: number;
  private readonly deadlineMs: number | undefined;
  private readonly cancelPollMs: number;
  private readonly registry: () => Promise<Registry>;
  private readonly unavailable: () => string;
  private readonly maxOutputBytes: number;

  constructor(
    private readonly store: Store,
    private readonly log: Log = quiet,
    /** The memory a conversion may use (tests replace it). */
    private readonly budget: () => number | null = () => memoryBudget(),
    opts: ConverterOpts = {},
  ) {
    this.workerId = opts.workerId ?? `${os.hostname()}:${process.pid}:${newJobId().slice(0, 6)}`;
    this.leaseMs = opts.leaseMs ?? LEASE_MS;
    this.pollMs = opts.pollMs ?? 5_000;
    this.deadlineMs = opts.deadlineMs;
    this.runsJobs = opts.runJobs ?? true;
    this.cancelPollMs = opts.cancelPollMs ?? 1_000;
    this.registry = opts.formats ?? formatRegistry;
    this.unavailable = opts.unavailable ?? (() => '');
    this.maxOutputBytes = opts.maxOutputBytes ?? CONVERT_OUTPUT_MAX_DEFAULT;
  }

  /** The formats the converting ffmpeg (this machine's, or the worker's) can convert between. */
  formats(): Promise<Registry> {
    return this.registry();
  }

  /**
   * Queues an H.264 copy of a video version (paste#9's request, unchanged). Asking again for the
   * same version returns its existing conversion (a failed one is retried). Throws
   * NotFoundError or ConvertError.
   */
  request(pasteId: string, name: string, ownerId?: string, opts: RequestOpts = {}): ConversionJob {
    const src = sourceOf(this.store, pasteId, name);
    const budget = this.budget();
    // Dedupe, cap and insert in one IMMEDIATE transaction: another process sharing the database
    // can't add a job (or the same job) in between.
    const r = this.store.immediate((): { job: ConversionJob; refused?: Error } => {
      const existing = this.store.getConversion(pasteId, name, src.ref);
      if (existing) {
        const live = existing.status === 'queued' || existing.status === 'running';
        // paste#9's request returns a done copy as it is; {to:'h264'} makes it again if it was deleted.
        if (opts.engine ? live || outputThere(this.store, existing) : existing.status !== 'failed' && existing.status !== 'cancelled') return { job: existing };
      }
      // A copy we made is H.264 already.
      if (name !== '' && this.store.listConversions(pasteId).some((c) => c.outName === name && c.status === 'done')) {
        throw new ConvertError(`${name} is already an H.264 copy`, 409);
      }
      if (src.facts?.videoCodec && !mayNotPlayEverywhere(src.facts)) throw new ConvertError('this video already plays in every browser', 409);
      if (opts.engine && ownerId !== undefined && this.store.countActiveJobs(ownerId) >= QUEUE_CAP) {
        throw new ConvertError(`you already have ${QUEUE_CAP} conversions waiting or running`, 429);
      }
      opts.check?.();
      const now = new Date();
      const c: Conversion = {
        id: newJobId(), pasteId, name, blobRef: src.ref, target: 'h264', options: {}, sourceFormat: 'video', ownerId,
        status: 'queued', progress: 0, outName: existing?.outName ?? outNameFor(this.store, pasteId, src.stem),
        createdAt: existing?.createdAt ?? now, updatedAt: now, queuedAt: nextQueuedAt(),
      };
      try {
        checkMemory(src.facts, budget);
      } catch (e) {
        // Kept, so Edit can say why when "Convert when published" was asked for.
        this.store.putConversion({ ...c, status: 'failed', error: (e as Error).message });
        return { job: this.store.getJob(c.id!)!, refused: e as Error };
      }
      this.store.putConversion(c);
      return { job: this.store.getJob(c.id!)! };
    });
    if (r.refused) throw r.refused;
    // The caller gets the state as queued; the worker may claim it at once.
    if (r.job.status === 'queued') this.kick();
    return r.job;
  }

  /**
   * Queues a conversion of one file to a registry target. 415 = not offered for this file,
   * 413 = over the category's caps, 429 = the user has QUEUE_CAP jobs waiting or running.
   * Asking again for the same version and target returns the job unless it failed, was
   * cancelled, or its output was deleted.
   */
  async submit(req: SubmitReq): Promise<ConversionJob> {
    const down = this.unavailable();
    if (down) throw new ConvertError(down, 503);
    const reg = await this.formats();
    const src = fileSourceOf(this.store, req.pasteId, req.source);
    const found = findPair(reg, src.contentType, req.to);
    if (!found) {
      const what = src.contentType || 'this file';
      throw new ConvertError(knownTarget(reg, req.to) ? `cannot convert ${what} to ${req.to}` : `unsupported target format: ${req.to}`, 415);
    }
    const { category, pair } = found;
    const caps = () => checkCaps(category, pair, { size: src.size, width: src.facts?.width, height: src.facts?.height, durationSec: src.facts?.durationSec });
    if (pair.to === 'h264') return this.request(req.pasteId, req.source, req.ownerId, { engine: true, check: caps });
    const budget = category.id === 'video' ? this.budget() : null;
    // Dedupe, cap and insert in one IMMEDIATE transaction (see request).
    const job = this.store.immediate((): ConversionJob => {
      const existing = this.store.getConversion(req.pasteId, req.source, src.ref, pair.to);
      if (existing && (existing.status === 'queued' || existing.status === 'running' || outputThere(this.store, existing))) return existing;
      if (this.store.countActiveJobs(req.ownerId) >= QUEUE_CAP) throw new ConvertError(`you already have ${QUEUE_CAP} conversions waiting or running`, 429);
      caps();
      if (category.id === 'video') checkMemory(src.facts, budget);
      const now = new Date();
      const id = newJobId();
      this.store.putConversion({
        id, pasteId: req.pasteId, name: req.source, blobRef: src.ref, target: pair.to, options: { ...pair.options }, sourceFormat: pair.from,
        ownerId: req.ownerId, status: 'queued', progress: 0, outName: outNameForExt(this.store, req.pasteId, src.stem, pair.ext),
        createdAt: existing?.createdAt ?? now, updatedAt: now, queuedAt: nextQueuedAt(),
      });
      return this.store.getJob(id)!;
    });
    if (job.status === 'queued') this.kick();
    return job;
  }

  /**
   * Cancels a queued or running job: a running ffmpeg here is killed now; one in another
   * process within its cancel poll (cancelPollMs, 1 s). Nothing is written. false = it had
   * already ended.
   */
  cancel(jobId: string): boolean {
    if (!this.store.cancelJob(jobId)) return false;
    if (this.current?.id === jobId) this.current.abort.abort();
    this.log.info({ job: jobId }, 'conversion_cancelled');
    return true;
  }

  /**
   * On start: removes scratch directories a crash left, fails jobs whose worker is gone (one
   * that was running is not run again, so a file that brought the server down can't do it on
   * every start), runs what is queued and keeps looking for new work.
   */
  resume(): void {
    this.stopped = false;
    this.releasing = false;
    if (!this.runsJobs) {
      // The worker container sweeps its own scratch and runs the queue; this process only
      // fails jobs whose worker is gone, as the worker itself would on its start.
      this.failExpired();
      return;
    }
    try {
      for (const d of sweepScratch()) this.log.info({ dir: d }, 'conversion_scratch_removed');
    } catch (e) {
      this.log.warn({ err: e }, 'conversion_scratch_sweep_failed');
    }
    this.failExpired();
    if (this.pollMs > 0 && !this.timer) {
      // A read first: an idle worker polling every second takes no write lock.
      this.timer = setInterval(() => {
        let work = true;
        try {
          work = this.store.jobsWaiting();
        } catch {
          /* closed store: pump logs it */
        }
        if (work) this.kick();
      }, this.pollMs);
      this.timer.unref();
    }
    this.kick();
  }

  /** Stops looking for work; a running job finishes. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * A clean stop (the worker's SIGTERM, paste#38): claims nothing more, kills the running
   * ffmpeg and puts its job back in the queue at its old place, for the next worker to run
   * from the start. Resolves true once nothing runs here, false if that took over `graceMs`
   * (the job then keeps its lease until it runs out, and is failed as an interrupted one).
   */
  async shutdown(graceMs = 20_000): Promise<boolean> {
    this.stop();
    this.releasing = true;
    this.current?.abort.abort();
    let t: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((r) => {
      t = setTimeout(() => r(false), graceMs);
    });
    try {
      return await Promise.race([this.idle().then(() => true), late]);
    } finally {
      clearTimeout(t);
    }
  }

  /** Resolves once nothing is queued or running here (tests). */
  idle(): Promise<void> {
    if (!this.busy) return Promise.resolve();
    return new Promise((r) => this.waiters.push(r));
  }

  private failExpired(): void {
    for (const j of this.store.failExpiredJobs('the server restarted while it was converting; try again')) {
      this.log.warn({ job: j.id, paste: j.pasteId, worker: j.leaseOwner }, 'conversion_worker_gone');
    }
  }

  /** Looks for work unless already working. */
  kick(): void {
    if (!this.runsJobs) return;
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      for (;;) {
        if (this.stopped) break;
        this.failExpired();
        const job = this.store.claimNextJob(this.workerId, this.leaseMs);
        if (!job) break;
        await this.run(job);
      }
    } catch (e) {
      // The store closed under us (a test's teardown) or the disk is gone; the next kick retries.
      this.log.error({ err: e }, 'conversion_queue_stopped');
    } finally {
      this.busy = false;
      for (const w of this.waiters.splice(0)) w();
    }
  }

  private async run(job: ConversionJob): Promise<void> {
    const t0 = Date.now();
    const abort = new AbortController();
    this.current = { id: job.id, abort };
    let pct = 0;
    let saved = 0;
    const renew = (progress?: number) => {
      let ok = false;
      try {
        ok = this.store.renewJobLease(job.id, this.workerId, this.leaseMs, progress);
      } catch {
        /* closed store */
      }
      if (!ok && !abort.signal.aborted) abort.abort();
      return ok;
    };
    // The heartbeat keeps the claim; the poll notices a cancel from another process (the web
    // process, when this is the worker container) within a second, and kills ffmpeg.
    const beat = setInterval(() => renew(), Math.max(50, Math.floor(this.leaseMs / 4)));
    beat.unref();
    const poll = setInterval(() => {
      let held = true;
      try {
        held = this.store.jobHeld(job.id, this.workerId);
      } catch {
        /* closed store: the heartbeat's renew says so */
      }
      if (!held && !abort.signal.aborted) abort.abort();
    }, Math.max(20, this.cancelPollMs));
    poll.unref();
    const progress = (p: number) => {
      pct = p;
      if (p - saved >= 2) {
        saved = p;
        renew(p);
      }
    };
    // The whole job's deadline: a source that never arrives must not hold the worker forever.
    let timedOut = '';
    let deadline: NodeJS.Timeout | null = null;
    let deadlineAt = 0;
    let expire = () => {};
    const startDeadline = (ffmpegMs: number) => {
      const ms = this.deadlineMs ?? ffmpegMs + JOB_SLACK_MS;
      deadlineAt = Date.now() + ms;
      expire = () => {
        if (timedOut) return;
        timedOut = `took longer than ${Math.max(1, Math.round(ms / 60_000))} min, stopped`;
        abort.abort();
      };
      deadline = setTimeout(expire, ms);
      deadline.unref();
    };
    // Past the deadline even if its timer has not fired yet (a busy event loop).
    const late = () => {
      if (deadlineAt && Date.now() >= deadlineAt) expire();
      return timedOut !== '';
    };
    let dir = '';
    try {
      fs.mkdirSync(scratchRoot(), { recursive: true });
      dir = fs.mkdtempSync(path.join(scratchRoot(), `job-${process.pid}-${job.id}-`));
      activeDirs.add(dir);
      const input = path.join(dir, 'in');
      let output: string;
      let mime: string;
      if (job.target === 'h264') {
        const src = sourceOf(this.store, job.pasteId, job.name);
        // Converts the version that was asked for; a newer upload gets its own conversion.
        if (src.ref !== job.blobRef) throw new ConvertError('the video was replaced before it could be converted', 409);
        checkMemory(src.facts, this.budget());
        output = path.join(dir, 'out.mp4');
        mime = 'video/mp4';
        startDeadline(TIMEOUT_MS);
        await copySource(src.open, input, abort.signal);
        // A video whose size wasn't known at upload is measured before it is decoded.
        if (!src.facts?.width || !src.facts?.height) checkMemory(await probeMedia(input, abort.signal), this.budget());
        const transfer = await transferOf(input, abort.signal);
        const hdr = transfer === 'smpte2084' || transfer === 'arib-std-b67';
        try {
          await runFfmpeg(h264Args(input, output, hdr), src.facts?.durationSec, progress, { signal: abort.signal, output, maxOutputBytes: this.maxOutputBytes });
        } catch (e) {
          // An ffmpeg built without zscale cannot tone-map; an SDR copy beats none.
          if (!hdr || abort.signal.aborted) throw e;
          this.log.warn({ paste: job.pasteId, name: job.name, err: e }, 'conversion_tone_map_failed');
          await runFfmpeg(h264Args(input, output, false), src.facts?.durationSec, progress, { signal: abort.signal, output, maxOutputBytes: this.maxOutputBytes });
        }
      } else {
        const reg = await this.formats();
        const src = fileSourceOf(this.store, job.pasteId, job.name);
        if (src.ref !== job.blobRef) throw new ConvertError('the file was replaced before it could be converted', 409);
        const found = findPair(reg, src.contentType, job.target);
        if (!found) throw new ConvertError(`this server no longer converts ${src.contentType || 'this file'} to ${job.target}`, 415);
        const { category, pair } = found;
        checkCaps(category, pair, { size: src.size });
        if (category.id === 'video') checkMemory(src.facts, this.budget());
        startDeadline(category.timeoutSec * 1000);
        await copySource(src.open, input, abort.signal);
        const facts = await probeMedia(input, abort.signal);
        checkCaps(category, pair, facts);
        // What the file really is: a GIF has no stored video facts, so its size is known only now.
        if (category.id === 'video') checkMemory(facts.width && facts.height ? facts : src.facts, this.budget());
        if (category.id === 'audio' && facts.hasAudio === false) throw new ConvertError('this file has no sound to convert', 422);
        output = path.join(dir, `out.${pair.ext}`);
        mime = pair.mime;
        // MP4 → GIF is cut at 30 s, so that is the length progress counts against.
        const duration = pair.to === 'gif' ? Math.min(facts.durationSec ?? 30, 30) : facts.durationSec;
        // -fs (an output option, so just before the output name): ffmpeg stops a byte past the
        // cap, and the size check fails the job.
        const args = jobArgs(category, pair, input, output, job.options);
        args.splice(args.length - 1, 0, '-fs', String(this.maxOutputBytes + 1));
        await runFfmpeg(args, duration, progress, { signal: abort.signal, timeoutMs: category.timeoutSec * 1000, output, maxOutputBytes: this.maxOutputBytes });
      }
      // Commit, only if the job is still ours (not cancelled) and the source still there: the
      // owner may have deleted the paste or the file while it ran.
      if (!renew(pct)) throw new Error('cancelled');
      fileSourceOf(this.store, job.pasteId, job.name);
      const meta = await this.outMeta(output, abort.signal);
      const size = fs.statSync(output).size;
      // The name is the job's unless another file has it; the insert never replaces a file, so
      // two workers (or an upload) racing for one name each keep theirs: the loser picks again.
      const nextName = () =>
        job.target === 'h264'
          ? outNameFor(this.store, job.pasteId, stemOf(job.outName.replace(/\.h264(-\d+)?\.mp4$/, '')))
          : outNameForExt(this.store, job.pasteId, stemOf(job.outName), path.extname(job.outName).slice(1));
      let outName = job.outName;
      const added = await pRetry(
        async () => {
          if (abort.signal.aborted) throw new Error('cancelled');
          // A cancel or the deadline stops the write and the upload; no row commits after either.
          const out = fs.createReadStream(output);
          try {
            return await this.store.addAttachmentStream(job.pasteId, outName, mime, out, { ifAbsent: true, signal: abort.signal, ownObject: true });
          } finally {
            // Also a stream the store rejected before reading it (the name was taken).
            // Absorb late fs.open errors if the scratch directory is removed before open settles.
            out.on('error', () => {
              /* stream already being destroyed after rejection or completion */
            });
            out.destroy();
          }
        },
        {
          retries: 20,
          factor: 1,
          minTimeout: 0,
          maxTimeout: 0,
          // No `signal`: p-retry would also throw after an attempt that committed, and the row would
          // stay behind a cancelled job. The attempt and shouldRetry check the abort themselves.
          shouldRetry: ({ error }) => !abort.signal.aborted && error instanceof NameTakenError,
          onFailedAttempt: ({ error, retriesLeft }) => {
            if (!abort.signal.aborted && error instanceof NameTakenError && retriesLeft > 0) {
              outName = nextName();
            }
          },
        },
      );
      // In, but past the deadline or cancelled meanwhile: the job does not succeed, and only the
      // bytes it committed go again.
      // The row goes at once; its object's delete is best-effort and not waited for.
      if (late() || abort.signal.aborted) {
        void this.store.removeAttachment(job.pasteId, outName, added.blobRef).catch((err) => {
          this.log.warn({ err, job: job.id, paste: job.pasteId, name: outName }, 'conversion_rollback_delete_failed');
        });
        throw new Error('cancelled');
      }
      if (!this.store.finishJob(job.id, this.workerId, { status: 'done', outName, outSize: size, outMeta: meta })) {
        // Cancelled while the file went in: a cancelled job writes nothing. Only the bytes this
        // job committed go; a file that replaced them since stays.
        void this.store.removeAttachment(job.pasteId, outName, added.blobRef).catch((err) => {
          this.log.warn({ err, job: job.id, paste: job.pasteId, name: outName }, 'conversion_rollback_delete_failed');
        });
        this.log.info({ job: job.id }, 'conversion_cancelled_while_committing');
        return;
      }
      this.log.info({ job: job.id, paste: job.pasteId, name: job.name, to: job.target, out: outName, ms: Date.now() - t0 }, 'conversion_done');
    } catch (e) {
      if (abort.signal.aborted && !timedOut) {
        let released = false;
        if (this.releasing) {
          try {
            released = this.store.releaseJob(job.id, this.workerId);
          } catch {
            /* closed store: the lease runs out instead */
          }
        }
        if (released) this.log.info({ job: job.id, paste: job.pasteId }, 'conversion_requeued');
        else this.log.info({ job: job.id, paste: job.pasteId }, 'conversion_stopped');
        return;
      }
      const gone = e instanceof NotFoundError;
      const msg = timedOut || (gone ? (job.target === 'h264' ? 'the video was deleted' : 'the file was deleted') : (e as Error).message);
      try {
        this.store.finishJob(job.id, this.workerId, { status: 'failed', error: msg });
      } catch {
        /* the paste was deleted meanwhile */
      }
      this.log[gone ? 'info' : 'error']({ job: job.id, paste: job.pasteId, name: job.name, to: job.target, err: e }, 'conversion_failed');
    } finally {
      clearInterval(beat);
      clearInterval(poll);
      if (deadline) clearTimeout(deadline);
      this.current = null;
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
        activeDirs.delete(dir);
      }
    }
  }

  private async outMeta(file: string, signal: AbortSignal): Promise<ConversionOutMeta | null> {
    const p = await probeMedia(file, signal);
    const m: ConversionOutMeta = {};
    if (p.width) m.width = p.width;
    if (p.height) m.height = p.height;
    if (p.durationSec && p.hasAudio !== undefined && (p.hasAudio || (p.hasVideo && p.durationSec > 0.2))) m.durationSec = Math.round(p.durationSec * 100) / 100;
    return Object.keys(m).length ? m : null;
  }
}

/** A conversion as paste#9's REST API returns it. */
export type ConversionResp = api.Conversion;

export function conversionResp(c: Conversion, publicUrl: string): ConversionResp {
  const r: ConversionResp = {
    name: c.name, status: c.status === 'cancelled' ? 'failed' : c.status, progress: Math.round(c.progress),
    output: { name: c.outName, url: `${publicUrl}/${c.pasteId}/files/${c.outName}` },
    updated_at: c.updatedAt.toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
  if (c.error) r.error = c.error;
  else if (c.status === 'cancelled') r.error = 'cancelled';
  return r;
}

/** A job as GET /api/convert/jobs/{jobId} returns it (paste#37). */
export type JobResp = api.Job;

/** Seconds left, from how long it has run and how far it got; undefined until it can tell. */
export function etaOf(j: ConversionJob, now = Date.now()): number | undefined {
  if (j.status !== 'running' || !j.startedAt || j.progress < 2) return undefined;
  const p = j.progress / 100;
  return Math.max(0, Math.round(((now - j.startedAt) / 1000) * ((1 - p) / p)));
}

export function jobResp(store: Store, j: ConversionJob, publicUrl: string): JobResp {
  const r: JobResp = { id: j.id, pasteId: j.pasteId, source: j.name, to: j.target, state: j.status, progress: j.status === 'done' ? 1 : Math.min(1, j.progress / 100) };
  if (j.status === 'queued') r.position = store.queuePosition(j.id);
  const eta = etaOf(j);
  if (eta !== undefined) r.etaSec = eta;
  if (j.status === 'done') {
    r.output = { name: j.outName, size: j.outSize ?? 0, url: `${publicUrl}/${j.pasteId}/files/${j.outName}` };
    if (j.outSize === null) {
      try {
        r.output.size = store.getAttachment(j.pasteId, j.outName).size;
      } catch {
        /* deleted since */
      }
    }
    if (j.outMeta?.width) r.output.width = j.outMeta.width;
    if (j.outMeta?.height) r.output.height = j.outMeta.height;
    if (j.outMeta?.durationSec) r.output.durationSec = j.outMeta.durationSec;
  }
  if (j.error) r.error = j.error;
  return r;
}

/** One line of GET /api/convert/queue. */
export type QueueRow = api.QueueRow;

export type QueueResp = api.Queue;

/**
 * Can this viewer see whose file a job converts? Their own job or paste, or a public paste
 * without a password. Private, unlisted (its name is a secret link's) and password-protected
 * pastes show as "private paste": no file name, no owner.
 */
function visibleTo(e: QueueEntry, viewerId: string): boolean {
  if (viewerId !== '' && (e.job.ownerId === viewerId || e.pasteOwnerId === viewerId)) return true;
  return e.visibility === 'public' && !e.hasPassword;
}

export function queueResp(store: Store, viewerId: string, now = Date.now()): QueueResp {
  const out: QueueResp = { waiting: [], ended: [] };
  let pos = 0;
  for (const e of store.queueSnapshot(now - ENDED_WINDOW_MS)) {
    const j = e.job;
    const mine = viewerId !== '' && j.ownerId === viewerId;
    const row: QueueRow = { from: j.sourceFormat, to: j.target, mine };
    if (visibleTo(e, viewerId)) {
      row.fileName = e.fileName;
      if (e.ownerName) row.owner = e.ownerName;
    }
    if (mine) row.jobId = j.id;
    if (j.status === 'running') {
      row.progress = Math.min(1, j.progress / 100);
      const eta = etaOf(j, now);
      if (eta !== undefined) row.etaSec = eta;
      if (!out.running) out.running = row;
      else out.waiting.unshift(row);
    } else if (j.status === 'queued') {
      row.position = ++pos;
      out.waiting.push(row);
    } else {
      row.endedState = j.status as QueueRow['endedState'];
      out.ended.push(row);
    }
  }
  return out;
}
