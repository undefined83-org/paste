// What the convert pages say about formats (paste#42, design B "Result bench"). Shared by the
// server load (which resolves /convert/{slug}) and the browser (which builds the bench). The
// pairs themselves come from GET /api/convert/formats; this module only names them, links them
// and words the category pages, so a pair the server drops disappears from every page.
import type { Category, FormatCategory, Formats, Pair } from '#lib/client/convert-api.ts';

export const CATEGORIES: Category[] = ['image', 'audio', 'video'];

/** Conversions one person may have waiting (the API answers 429 past it). */
export const MAX_WAITING = 10;

const CODEC: Record<string, string> = { h264: 'H.264', hevc: 'HEVC', av1: 'AV1', vp9: 'VP9' };
/** A video codec's display name: "H.264", "HEVC"; unknown ones upper-cased. */
export const codecName = (c: string) => CODEC[c] ?? c.toUpperCase();

/** One file of the caller's pastes, as the "From a paste" sheet lists it. name '' = the paste's own bytes. */
export interface PickFile {
  name: string;
  /** The file name people see (the paste's filename for its own bytes). */
  label: string;
  contentType: string;
  size: number;
  /** Serves the bytes (thumbnail, decoding for the bench). */
  url: string;
  /** Downloads them. */
  dl: string;
  /** Video facts from the upload probe, when there are any. */
  media?: { codec?: string; bitDepth?: number; w?: number; h?: number; dur?: number; audio?: string | null };
}

export interface PickPaste {
  id: string;
  title: string;
  visibility: string;
  files: PickFile[];
}

/** Source formats, by the ids the pairs use (jpg is folded into jpeg). */
export const SRC_LABEL: Record<string, string> = {
  png: 'PNG', jpeg: 'JPEG', webp: 'WebP', gif: 'GIF', heic: 'HEIC', avif: 'AVIF',
  wav: 'WAV', flac: 'FLAC', mp3: 'MP3', m4a: 'M4A', aac: 'AAC', opus: 'Opus', ogg: 'Ogg',
  mp4: 'MP4', mov: 'MOV', hevc: 'HEVC MP4', video: 'Video', agif: 'GIF',
};

/** Targets, by the pair's `to`. */
export const TARGET_LABEL: Record<string, string> = {
  jpeg: 'JPEG', png: 'PNG', webp: 'WebP',
  mp3: 'MP3', aac: 'AAC', opus: 'Opus', flac: 'FLAC', wav: 'WAV',
  h264: 'H.264 MP4', mp4: 'MP4', gif: 'GIF',
};

export const norm = (id: string) => (id === 'jpg' ? 'jpeg' : id);
const slugPart = (id: string) => (id === 'jpeg' ? 'jpg' : id === 'aac' ? 'm4a' : id);
const VIDEO_CONTAINERS = new Set(['mp4', 'mov', 'm4v']);

export interface PairInfo extends Pair {
  cat: Category;
  /** The server's `from` before a generic source ('audio', a video's sound) was split into one page per format. */
  rawFrom: string;
  slug: string;
  /** "PNG to WebP". */
  title: string;
  /** The target alone, "WebP". */
  target: string;
  /** `to` exactly as the server names it, for POST /convert. */
  wireTo: string;
}

const PAIR_LABEL = / to | → |->/i;

export function targetLabel(to: string, ctx?: { label?: string }): string {
  const t = norm(to);
  if (TARGET_LABEL[t]) return TARGET_LABEL[t];
  if (ctx?.label) return PAIR_LABEL.test(ctx.label) ? ctx.label.split(PAIR_LABEL).pop()!.trim() : ctx.label;
  return t.toUpperCase();
}

/** The formats a generic audio pair gets a page for, and the containers a video's sound comes in. */
const AUDIO_SOURCES = ['wav', 'flac', 'mp3', 'm4a', 'opus'];
const SOUND_CONTAINERS = ['mp4', 'mov'];

function pairInfo(cat: Category, p: Pair, rawFrom = p.from): PairInfo {
  const from = norm(p.from);
  const to = norm(p.to);
  const target = targetLabel(to, p);
  const fromVideo = cat === 'audio' && VIDEO_CONTAINERS.has(from);
  let slug: string;
  if (cat === 'video' && to === 'h264') slug = 'video-to-h264';
  else if (fromVideo) slug = `${from}-audio-to-${slugPart(to)}`;
  else slug = `${slugPart(from === 'agif' ? 'gif' : from)}-to-${slugPart(to)}`;
  let title = '';
  if (!(cat === 'video' && to === 'h264') && / to /i.test(p.label)) title = p.label;
  if (!title) {
    if (cat === 'video' && to === 'h264') title = 'HEVC / AV1 / 10-bit MP4 to H.264';
    else title = `${SRC_LABEL[from] ?? from.toUpperCase()}${fromVideo ? ' audio' : ''} to ${target}`;
  }
  return { ...p, from, to, cat, rawFrom, slug, title, target, wireTo: p.to };
}

/** Every pair the server offers, in its order, each with its page. */
export function allPairs(f: Pick<Formats, 'categories'>): PairInfo[] {
  return f.categories.flatMap((c) => {
    const ps = c.pairs.flatMap((p) => {
      // "Audio → MP3" covers any sound: one page per format people look for, as the design lists them.
      if (c.id === 'audio' && p.from === 'audio')
        return AUDIO_SOURCES.filter((s) => s !== norm(p.to) && !(s === 'm4a' && norm(p.to) === 'aac')).map((s) => pairInfo(c.id, { ...p, from: s }, p.from));
      if (c.id === 'audio' && p.from === 'video') return SOUND_CONTAINERS.map((s) => pairInfo(c.id, { ...p, from: s }, p.from));
      return [pairInfo(c.id, p)];
    });
    return c.id === 'audio' ? ps.map((p, i) => [p, i] as const).sort((a, b) => audioOrder(a[0]) - audioOrder(b[0]) || a[1] - b[1]).map((x) => x[0]) : ps;
  });
}

const audioOrder = (p: PairInfo) => {
  const i = AUDIO_SOURCES.indexOf(p.from);
  return i >= 0 ? i : AUDIO_SOURCES.length + SOUND_CONTAINERS.indexOf(p.from);
};

export function category(f: Formats, id: Category): FormatCategory | undefined {
  return f.categories.find((c) => c.id === id);
}

export type Resolved = { kind: 'category'; cat: Category } | { kind: 'pair'; pair: PairInfo };

/** /convert/{slug}: a category with pairs, a pair, or nothing (404). */
export function resolveSlug(f: Formats, slug: string): Resolved | null {
  const c = f.categories.find((x) => x.id === slug);
  if (c && c.pairs.length) return { kind: 'category', cat: c.id };
  const p = allPairs(f).find((x) => x.slug === slug);
  return p ? { kind: 'pair', pair: p } : null;
}

// ── wording ──

const KB = 1024;
const MB = 1024 * 1024;

/** Sizes as the bench shows them: binary units, three significant figures at most. */
export function fmtSize(b: number | null | undefined): string {
  if (b == null || !Number.isFinite(b)) return '—';
  if (b >= 100 * MB) return Math.round(b / MB) + ' MiB';
  if (b >= 10 * MB) return (b / MB).toFixed(1) + ' MiB';
  if (b >= MB) return (b / MB).toFixed(2) + ' MiB';
  if (b >= 100 * KB) return Math.round(b / KB) + ' KiB';
  return (b / KB).toFixed(1) + ' KiB';
}

export function fmtDur(s: number): string {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${m}:${String(ss).padStart(2, '0')}`;
}

export function fmtWait(s: number): string {
  s = Math.round(s);
  return s < 60 ? `${Math.max(1, s)} s` : fmtDur(s);
}

export function ordinal(n: number): string {
  const k = n % 10 > 3 || Math.floor((n % 100) / 10) === 1 ? 0 : n % 10;
  return n + (['th', 'st', 'nd', 'rd'][k] ?? 'th');
}

/** A cap in the units people say: "50 MB". */
export function fmtCapBytes(b: number): string {
  return `${Math.round(b / (b % MB === 0 ? MB : 1e6))} MB`;
}

export function fmtCapSeconds(s: number): string {
  if (s >= 3600 && s % 3600 === 0) return `${s / 3600} hour${s === 3600 ? '' : 's'}`;
  if (s >= 60 && s % 60 === 0) return `${s / 60} minute${s === 60 ? '' : 's'}`;
  return `${s} s`;
}

const list = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`);
const uniq = <T,>(xs: T[]) => [...new Set(xs)];

export const CAT_TITLE: Record<Category, string> = { image: 'Images', audio: 'Audio', video: 'Video' };
export const CAT_H1: Record<Category, string> = { image: 'Image conversions', audio: 'Audio conversions', video: 'Video conversions' };

/** The longest GIF the server makes, from the mp4-to-gif pair's options (30 s by default). */
export function gifMaxSeconds(p: Pair | undefined): number {
  const v = p?.caps?.maxSeconds ?? p?.options?.maxSeconds;
  return typeof v === 'number' && v > 0 ? v : 30;
}
export function gifMaxWidth(p: Pair | undefined): number {
  const v = p?.caps?.maxWidth ?? p?.options?.maxWidth;
  return typeof v === 'number' && v > 0 ? v : 480;
}

/** The category page's lead, from what the server offers and its caps. */
export function categoryLead(f: Formats, id: Category): string {
  const c = category(forUpload(f), id);
  if (!c) return '';
  const ps = allPairs({ categories: [c] });
  if (id === 'image') {
    const ins = uniq(ps.map((p) => p.from)).map((x) => (x === 'gif' ? 'GIF (first frame)' : SRC_LABEL[x] ?? x.toUpperCase()));
    const outs = uniq(ps.map((p) => p.target));
    const px = c.caps.maxPixels ? ` and ${Math.round(c.caps.maxPixels / 1e6)} megapixels` : '';
    const missing = ['heic', 'avif'].filter((x) => !ps.some((p) => p.from === x)).map((x) => SRC_LABEL[x]);
    return `${list(ins)} in; ${list(outs)} out. Up to ${fmtCapBytes(c.caps.maxBytes)}${px}.${missing.length ? ` No ${list(missing)} yet.` : ''}`;
  }
  if (id === 'audio') {
    const outs = uniq(ps.map((p) => (p.ext && p.ext !== p.to ? `${p.target} (.${p.ext})` : p.target)));
    const secs = c.caps.maxSeconds ? ` and ${fmtCapSeconds(c.caps.maxSeconds)}` : '';
    const fromVideo = ps.some((p) => VIDEO_CONTAINERS.has(p.from));
    const videoNote = fromVideo ? ', including a video’s sound track,' : '';
    return `Anything the server’s ffmpeg can decode${videoNote} into ${list(outs)}. Up to ${fmtCapBytes(c.caps.maxBytes)}${secs}.`;
  }
  const parts: string[] = [];
  if (ps.some((p) => p.to === 'h264')) parts.push('Any MP4 that may not play everywhere into H.264');
  if (ps.some((p) => p.to === 'mp4')) parts.push('GIF into MP4');
  const g = ps.find((p) => p.to === 'gif');
  if (g) parts.push(`short MP4 into GIF (${gifMaxSeconds(g)} s and ${gifMaxWidth(g)} px at most)`);
  const lead = parts.length > 1 ? `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}` : parts.join('');
  return `${lead}. No VP9 or AV1 output.`;
}

/** The formats as they hold for a file still to be uploaded. */
export function forUpload(f: Formats): Formats {
  const max = f.maxUploadBytes;
  return { ...f, categories: f.categories.map((c) => ({ ...c, caps: { ...c.caps, maxBytes: Math.min(c.caps.maxBytes, max) } })) };
}

/** The one-line limit under "Pick a PNG" on a pair page. */
export function limitsLine(f: Formats, id: Category): string {
  const c = category(forUpload(f), id);
  if (!c) return '';
  if (id === 'image') return `Up to ${fmtCapBytes(c.caps.maxBytes)}${c.caps.maxPixels ? ` and ${Math.round(c.caps.maxPixels / 1e6)} MP` : ''}.`;
  if (id === 'audio') return `Up to ${fmtCapBytes(c.caps.maxBytes)}${c.caps.maxSeconds ? ` and ${fmtCapSeconds(c.caps.maxSeconds)}` : ''}.`;
  const g = c.pairs.find((p) => norm(p.to) === 'gif');
  return g ? `Short clips for GIF: ${gifMaxSeconds(g)} s at most.` : `Up to ${fmtCapBytes(c.caps.maxBytes)}.`;
}

/** The two category-specific boxes under "Limits". */
export function limitBoxes(f: Formats, id: Category): [string, string][] {
  const c = category(forUpload(f), id);
  if (!c) return [];
  const t: [string, string] = [fmtCapSeconds(c.timeoutSec), 'A job that runs longer is stopped; nothing is kept.'];
  if (id === 'image') {
    const px = c.caps.maxPixels ? `, ${Math.round(c.caps.maxPixels / 1e6)} MP` : '';
    return [[`${fmtCapBytes(c.caps.maxBytes)}${px}`, 'Bigger images are refused before upload.'], t];
  }
  if (id === 'audio') {
    const secs = c.caps.maxSeconds ? `, ${fmtCapSeconds(c.caps.maxSeconds)}` : '';
    return [[`${fmtCapBytes(c.caps.maxBytes)}${secs}`, 'Longer or bigger sources are refused before upload.'], t];
  }
  return [['Memory guard', 'A video too large for the server’s spare memory is refused, with the numbers.'], t];
}

/** "a PNG", "an MP4", "an HEVC MP4". */
export function article(word: string): string {
  return (/^[AEFHILMNORSX]/.test(word) ? 'an ' : 'a ') + word;
}
