// What is inside an uploaded video (paste#9). `video/mp4` names the container, not the codecs:
// a 10-bit HEVC MP4 plays its sound with a black picture, and no error, in a browser that
// cannot decode HEVC. ffprobe reads the streams once, at upload; the page then asks the
// viewer's browser about the exact codec string before playing (MediaCapabilities), and the
// owner is told when the format is one that many browsers cannot play.
import { execFile } from 'node:child_process';
import { readFfprobePath } from './config';

/** The facts kept per video version. Every field is optional: ffprobe may not know it. */
export interface MediaFacts {
  container?: string;
  videoCodec?: string;
  /** The stream's fourcc as stored, e.g. hvc1, hev1, avc1, av01, vp09. */
  codecTag?: string;
  profile?: string;
  pixFmt?: string;
  bitDepth?: number;
  width?: number;
  height?: number;
  /** Display rotation in degrees, from the stream's side data. */
  rotation?: number;
  durationSec?: number;
  audioCodec?: string;
  /**
   * RFC 6381 codecs value for the video stream, what MediaCapabilities and canPlayType are
   * asked about (e.g. `hvc1.2.4.L120.B0`). Approximate where ffprobe does not report the
   * flags; the profile and bit depth, which decide decodability, are exact.
   */
  codecs?: string;
  /** The MIME type plus codecs, ready for the browser: `video/mp4; codecs="hvc1.2.4.L120.B0"`. */
  contentType?: string;
}

/** ffprobe must answer within this, and print no more than this. */
const PROBE_TIMEOUT_MS = 15_000;
const PROBE_MAX_OUTPUT = 1 << 20;

/**
 * Allowed input protocols and container/media demuxers for ffprobe and ffmpeg.
 * Blocks network protocols (http, https, tcp, tls, crypto, ...) and playlist/manifest
 * demuxers (hls, concat, dash, sdp, ...) that can trigger SSRF or local file reads.
 */
export const FFPROBE_PROTOCOL_WHITELIST = 'file';
export const FFMPEG_PROTOCOL_WHITELIST = 'file,pipe';

export const VIDEO_FORMAT_WHITELIST = [
  'mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2',
  'matroska', 'webm', 'avi', 'flv', 'ogg', 'mpegts', 'mpeg', 'asf', 'mxf',
].join(',');

export const AUDIO_FORMAT_WHITELIST = Array.from(new Set([
  'mp3', 'wav', 'w64', 'flac', 'ogg', 'aac', 'aiff', 'caf',
  'amr', 'amrnb', 'amrwb', 'ac3', 'eac3', 'dts', 'ape', 'mpc', 'mpc8', 'tta', 'wv', 'au', 'voc',
  ...VIDEO_FORMAT_WHITELIST.split(','),
])).join(',');

export const IMAGE_FORMAT_WHITELIST = [
  'png_pipe', 'apng', 'jpeg_pipe', 'mjpeg', 'webp_pipe', 'gif',
  'mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2',
  'bmp_pipe', 'tiff_pipe', 'image2',
].join(',');

export const MEDIA_FORMAT_WHITELIST = Array.from(new Set([
  ...VIDEO_FORMAT_WHITELIST.split(','),
  ...AUDIO_FORMAT_WHITELIST.split(','),
  ...IMAGE_FORMAT_WHITELIST.split(','),
])).join(',');

let ffprobePath = readFfprobePath();
/** For tests. */
export function setFfprobePath(p: string): void {
  ffprobePath = p;
}

interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  codec_tag_string?: string;
  profile?: string;
  pix_fmt?: string;
  bits_per_raw_sample?: string;
  width?: number;
  height?: number;
  level?: number;
  side_data_list?: { rotation?: number }[];
  tags?: { rotate?: string };
}
interface ProbeOutput {
  streams?: ProbeStream[];
  format?: { format_name?: string; duration?: string };
}

/**
 * Runs `bin` (an ffprobe) with `args`. `signal` sends SIGKILL at once; `done` then runs after the child has exited
 * and been reaped. Don't pass `signal` to execFile: it sends SIGTERM whatever `killSignal` says,
 * and calls back before the exit, so a process leaving right after could orphan a live probe.
 */
export function runFfprobe(
  bin: string,
  args: string[],
  opts: { timeout: number; maxBuffer?: number },
  signal: AbortSignal | undefined,
  done: (err: Error | null, stdout: string) => void,
): void {
  const child = execFile(bin, args, { ...opts, killSignal: 'SIGKILL' }, (err, stdout) => {
    signal?.removeEventListener('abort', kill);
    done(err, String(stdout));
  });
  function kill(): void {
    child.kill('SIGKILL');
    // A descendant holding the pipes must not keep `done` waiting after the child is gone.
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
  signal?.addEventListener('abort', kill, { once: true });
}

/**
 * Probes a local file. Resolves null when ffprobe is missing, fails, times out or finds no
 * video stream: a probe never blocks or fails an upload, it only informs. `signal` kills
 * ffprobe at once (a cancelled or shutting-down conversion) and resolves null.
 */
export function probeFile(file: string, mime = 'video/mp4', signal?: AbortSignal): Promise<MediaFacts | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(null);
    runFfprobe(
      ffprobePath,
      [
        '-v', 'error',
        '-protocol_whitelist', FFPROBE_PROTOCOL_WHITELIST,
        '-format_whitelist', VIDEO_FORMAT_WHITELIST,
        '-print_format', 'json',
        '-show_format', '-show_streams',
        '--', file,
      ],
      { timeout: PROBE_TIMEOUT_MS, maxBuffer: PROBE_MAX_OUTPUT },
      signal,
      (err, stdout) => {
        if (err) return resolve(null);
        try {
          resolve(factsFrom(JSON.parse(stdout) as ProbeOutput, mime));
        } catch {
          resolve(null);
        }
      },
    );
  });
}

/** probeFile as the store calls it: a video, stopped by the write's signal. */
export const probeVideo = (file: string, signal?: AbortSignal): Promise<MediaFacts | null> => probeFile(file, 'video/mp4', signal);

/** Turns ffprobe's JSON into MediaFacts (exported for tests). */
export function factsFrom(out: ProbeOutput, mime = 'video/mp4'): MediaFacts | null {
  const v = out.streams?.find((s) => s.codec_type === 'video' && s.codec_name !== 'mjpeg' && s.codec_name !== 'png');
  if (!v) return null;
  const a = out.streams?.find((s) => s.codec_type === 'audio');
  const bitDepth = depthOf(v);
  const rot = v.side_data_list?.find((d) => typeof d.rotation === 'number')?.rotation ?? (v.tags?.rotate ? Number(v.tags.rotate) : undefined);
  const facts: MediaFacts = {
    container: out.format?.format_name,
    videoCodec: v.codec_name,
    codecTag: v.codec_tag_string && !v.codec_tag_string.startsWith('[') ? v.codec_tag_string : undefined,
    profile: v.profile,
    pixFmt: v.pix_fmt,
    bitDepth,
    width: v.width,
    height: v.height,
    rotation: rot !== undefined && Number.isFinite(rot) ? Math.abs(rot) % 360 : undefined,
    durationSec: out.format?.duration ? Math.round(Number(out.format.duration) * 10) / 10 : undefined,
    audioCodec: a?.codec_name,
  };
  facts.codecs = codecsOf(v, bitDepth);
  const base = mime.split(';')[0].trim() || 'video/mp4';
  if (facts.codecs) facts.contentType = `${base}; codecs="${facts.codecs}${a ? audioCodecs(a) : ''}"`;
  return Object.fromEntries(Object.entries(facts).filter(([, x]) => x !== undefined && x !== '')) as MediaFacts;
}

function depthOf(v: ProbeStream): number | undefined {
  const raw = Number(v.bits_per_raw_sample);
  if (Number.isFinite(raw) && raw > 0) return raw;
  const m = /p(\d{2})(le|be)?$/.exec(v.pix_fmt ?? '');
  if (m) return Number(m[1]);
  return v.pix_fmt ? 8 : undefined;
}

const hex2 = (n: number) => n.toString(16).padStart(2, '0');

/** RFC 6381 codecs value for the video stream. */
function codecsOf(v: ProbeStream, depth = 8): string | undefined {
  const level = v.level ?? -99;
  switch (v.codec_name) {
    case 'h264': {
      // avc1.PPCCLL: profile_idc, constraint flags (not reported: 00), level_idc.
      const idc: Record<string, number> = { Baseline: 66, 'Constrained Baseline': 66, Main: 77, Extended: 88, High: 100, 'High 10': 110, 'High 4:2:2': 122, 'High 4:4:4 Predictive': 244 };
      const p = idc[v.profile ?? ''] ?? 100;
      return `avc1.${hex2(p)}${p === 66 && v.profile === 'Constrained Baseline' ? 'e0' : '00'}${hex2(level > 0 ? level : 40)}`;
    }
    case 'hevc': {
      // hvc1.<profile>.<compat>.L<level>.B0: Main 1/6, Main 10 2/4 (the common values).
      const tag = v.codec_tag_string === 'hev1' ? 'hev1' : 'hvc1';
      const main10 = depth > 8 || /10/.test(v.profile ?? '');
      return `${tag}.${main10 ? '2.4' : '1.6'}.L${level > 0 ? level : 120}.B0`;
    }
    case 'av1': {
      const p = /High/.test(v.profile ?? '') ? 1 : /Professional/.test(v.profile ?? '') ? 2 : 0;
      return `av01.${p}.08M.${String(depth).padStart(2, '0')}`;
    }
    case 'vp9': {
      const p = depth > 8 ? 2 : 0;
      return `vp09.${hex2(p)}.40.${String(depth).padStart(2, '0')}`;
    }
    case 'vp8':
      return 'vp8';
    default:
      return undefined;
  }
}

function audioCodecs(a: ProbeStream): string {
  switch (a.codec_name) {
    case 'aac': return ', mp4a.40.2';
    case 'mp3': return ', mp4a.40.34';
    case 'opus': return ', opus';
    case 'vorbis': return ', vorbis';
    case 'flac': return ', flac';
    default: return '';
  }
}

/**
 * Whether many browsers cannot play this video: HEVC (no decoder in Firefox, nor in Chrome
 * without hardware support), anything above 8 bits per sample, AV1 (no hardware decoder on
 * older devices). It is a likelihood, not a test of anyone's browser; the viewer's own
 * browser is asked on the page. Unknown facts are not flagged.
 */
export function mayNotPlayEverywhere(f: MediaFacts | null | undefined): string | null {
  if (!f?.videoCodec) return null;
  if (f.videoCodec === 'hevc') return `HEVC${f.bitDepth && f.bitDepth > 8 ? ` ${f.bitDepth}-bit` : ''}`;
  if (f.videoCodec === 'av1') return `AV1${f.bitDepth && f.bitDepth > 8 ? ` ${f.bitDepth}-bit` : ''}`;
  if (f.bitDepth && f.bitDepth > 8) return `${NAMES[f.videoCodec] ?? f.videoCodec.toUpperCase()} ${f.bitDepth}-bit`;
  if (f.videoCodec === 'h264' && /4:4:4|4:2:2/.test(f.profile ?? '')) return `H.264 ${f.profile}`;
  return null;
}

/** The facts as the REST API and MCP return them (snake_case, stable). */
export interface MediaResp {
  video_codec?: string;
  codecs?: string;
  bit_depth?: number;
  width?: number;
  height?: number;
  duration_sec?: number;
  audio_codec?: string;
  /** Set when many browsers cannot play this format: "HEVC 10-bit". */
  may_not_play_everywhere?: string;
}

export function mediaResp(f: MediaFacts | null | undefined): MediaResp | undefined {
  if (!f) return undefined;
  const r: MediaResp = {
    video_codec: f.videoCodec, codecs: f.codecs, bit_depth: f.bitDepth,
    width: f.width, height: f.height, duration_sec: f.durationSec, audio_codec: f.audioCodec,
    may_not_play_everywhere: mayNotPlayEverywhere(f) ?? undefined,
  };
  return Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined)) as MediaResp;
}

/** What the view page's player needs (paste#9): the browser-facing content type, a label, the size. */
export interface PageMedia {
  /** The paste's own MIME type with the probed codecs: what the browser is asked about. */
  contentType?: string;
  /** "HEVC 10-bit", "H.264": names the format in the fallback. */
  label?: string;
  width?: number;
  height?: number;
}

const NAMES: Record<string, string> = { h264: 'H.264', hevc: 'HEVC', av1: 'AV1', vp9: 'VP9', vp8: 'VP8', mpeg4: 'MPEG-4', prores: 'ProRes' };

export function pageMedia(f: MediaFacts | null | undefined, mime: string): PageMedia | null {
  if (!f) return null;
  const base = (mime || 'video/mp4').split(';')[0].trim() || 'video/mp4';
  // The audio part of the probed contentType (", mp4a.40.2"), if any.
  const audio = /codecs="[^",]+(, [^"]+)"/.exec(f.contentType ?? '')?.[1] ?? '';
  const name = NAMES[f.videoCodec ?? ''] ?? (f.videoCodec ?? '').toUpperCase();
  return {
    contentType: f.codecs ? `${base}; codecs="${f.codecs}${audio}"` : undefined,
    label: mayNotPlayEverywhere(f) ?? (name ? `${name}${f.bitDepth && f.bitDepth > 8 ? ` ${f.bitDepth}-bit` : ''}` : undefined),
    width: f.width,
    height: f.height,
  };
}
