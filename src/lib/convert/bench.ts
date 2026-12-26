// The bench (paste#42, design B): every format a source can become, as a predicted result —
// its size against the original, what it keeps and loses, the time it takes. Images are
// predicted by really encoding them in the browser (the sizes come in as `encoded`); sound and
// video from duration × bitrate. Pure functions over the server's pairs, so the pages and the
// tests compute the same rows.
import type { Caps, Category } from '#lib/client/convert-api.ts';
import { SRC_LABEL, fmtDur, gifMaxSeconds, gifMaxWidth, norm, type PairInfo } from './catalog';

const KB = 1024;
const MB = 1024 * 1024;

/** A file on the bench: a picked one, one from a paste, or a synthetic sample. */
export interface Source {
  key: string;
  name: string;
  kind: Category;
  /** Format id as the pairs name it: png, jpeg, webp, gif, wav, flac, mp3, m4a, opus, mp4, mov, hevc, agif (an animated GIF as video)… */
  fmt: string;
  size: number;
  w?: number;
  h?: number;
  alpha?: boolean;
  dur?: number;
  /** Display line for sound and video: "H.264 1920×1080", "PCM 16-bit, 44.1 kHz stereo". */
  codec?: string;
  /** Highest frequency the sound holds, kHz. */
  ceil?: number;
  lossless?: boolean;
  /** A video's sound track; null = none, undefined = unknown (taken as present). */
  audio?: { codec: string; ceil: number } | null;
  /** The video stream already plays everywhere (8-bit H.264). */
  plain?: boolean;
  /** Why it cannot be converted, found before any upload. */
  refuse?: Refusal;
  /** A synthetic sample (no real bytes for sound and video). */
  sample?: boolean;
  /** The server converts it but this browser cannot decode it (HEIC outside Safari): no picture, no encoded sizes. */
  noPreview?: boolean;
}

export type Refusal =
  | { kind: 'type'; label: string; accepted: string; message?: string }
  | {
      kind: 'size';
      bytes: number;
      maxBytes: number;
      pixels?: number;
      maxPixels?: number;
      seconds?: number;
      maxSeconds?: number;
      cat: Category;
      message?: string;
    };

export interface Target {
  pair: PairInfo;
  /** Why this result is not on offer, or null. */
  off: string | null;
  firstFrame?: boolean;
}

export type Fact = [cls: '' | 'w' | 'x', text: string];

export interface Prediction {
  size: number | null;
  /** Seconds of conversion time. */
  time: number;
  facts: Fact[];
}

const ORDER: Category[] = ['video', 'image', 'audio'];
const VIDEO_IDS = new Set(['mp4', 'mov', 'm4v', 'hevc', 'video', 'av1']);
const SOUND_FROM = new Set(['mp4', 'mov']);

/** The results a source can become, in display order, with the reason a result is out. */
export function targetsFor(s: Source, pairs: PairInfo[], caps: Partial<Record<Category, Caps>> = {}): Target[] {
  const out: Target[] = [];
  const seen = new Set<string>();
  const add = (p: PairInfo, off: string | null, firstFrame?: boolean) => {
    if (seen.has(p.to)) return;
    seen.add(p.to);
    out.push({ pair: p, off, firstFrame });
  };
  const byCat = (c: Category) => pairs.filter((p) => p.cat === c);
  if (s.kind === 'image') {
    for (const p of byCat('image')) if (p.from === s.fmt && p.to !== s.fmt) add(p, null);
    return out;
  }
  if (s.kind === 'audio') {
    // A format without its own pages (AAC, Ogg…) takes the generic 'audio' pairs.
    const own = byCat('audio').some((p) => p.from === s.fmt);
    for (const p of byCat('audio'))
      if ((own ? p.from === s.fmt : p.rawFrom === 'audio') && p.to !== s.fmt && !(s.fmt === 'm4a' && p.to === 'aac')) add(p, null);
    return out;
  }
  if (s.fmt === 'agif') {
    for (const c of ORDER)
      for (const p of byCat(c)) {
        if (c === 'video' && (p.from === 'gif' || p.from === 'agif')) add(p, null);
        if (c === 'image' && p.from === 'gif') add(p, null, true);
      }
    return out;
  }
  const container = s.fmt === 'mov' ? 'mov' : 'mp4';
  for (const c of ORDER)
    for (const p of byCat(c)) {
      if (c === 'video' && VIDEO_IDS.has(p.from)) {
        if (p.to === 'h264') add(p, s.plain ? 'Already H.264: it plays everywhere' : null);
        else if (p.to === 'gif') {
          const max = gifMaxSeconds(p);
          add(p, s.dur != null && s.dur > max ? `${fmtDur(s.dur)} long; GIF takes ${max} s at most` : null);
        } else add(p, null);
      }
      if (c === 'audio' && (p.from === container || (p.rawFrom === 'video' && !SOUND_FROM.has(s.fmt)))) {
        add(p, s.audio === null ? 'No sound track in this video' : soundOver(s, caps.audio));
      }
    }
  return out;
}

/** Its sound goes through the audio category's caps, which the video's own don't cover (paste#37). */
function soundOver(s: Source, c: Caps | undefined): string | null {
  if (!c) return null;
  if (s.size > c.maxBytes) return `Over the ${Math.round(c.maxBytes / 1048576)} MB sound limit`;
  if (c.maxSeconds && s.dur != null && s.dur > c.maxSeconds) return `${fmtDur(s.dur)} long; sound takes ${fmtDur(c.maxSeconds)} at most`;
  return null;
}

/** 0–1 from an option that may be either 0–1 or 0–100. */
export function quality(p: PairInfo): number | undefined {
  const q = p.options?.quality;
  if (typeof q !== 'number' || q <= 0) return undefined;
  return q > 1 ? q / 100 : q;
}

const CUT: Record<string, number> = { mp3: 19.5, aac: 17, opus: 20 };
const SPEED: Record<string, number> = { mp3: 70, aac: 90, opus: 110, flac: 250, wav: 400 };
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Highest frequency (kHz) a lossy target keeps. */
export function cutoff(p: PairInfo): number {
  return num(p.options?.cutoffKhz) ?? num(p.options?.lowpassKhz) ?? CUT[p.to] ?? 20;
}

export function sourceCeil(s: Source): number {
  return s.kind === 'audio' ? (s.ceil ?? 22.05) : (s.audio?.ceil ?? 16);
}

/** What the sound keeps after this target: its cutoff, or everything for lossless. */
export function keptKhz(s: Source, p: PairInfo): number {
  const c = sourceCeil(s);
  return p.lossy ? Math.min(c, cutoff(p)) : c;
}

const fmtKhz = (k: number) => (Number.isInteger(k) ? String(k) : k.toFixed(1).replace(/\.0$/, ''));

/** The bench numbers for one result. `encoded` = the browser's encode size for image targets. */
export function predict(s: Source, t: Target, encoded?: number | null): Prediction {
  const p = t.pair;
  const f: Fact[] = [];
  if (p.cat === 'image') {
    const mp = ((s.w ?? 0) * (s.h ?? 0)) / 1e6;
    if (t.firstFrame) f.push(['w', 'First frame only']);
    if (!p.lossy) {
      f.push(['', 'Lossless']);
      if (s.fmt === 'jpeg' || s.fmt === 'webp') f.push(['w', `No sharper than the ${SRC_LABEL[s.fmt]}`]);
    } else f.push(['', `Lossy, quality ${Math.round((quality(p) ?? 0.8) * 100)}`]);
    if (s.alpha) f.push(p.to === 'jpeg' ? ['w', 'Transparency turns white'] : ['', 'Keeps transparency']);
    if (p.to === 'jpeg') f.push(['', 'Opens anywhere']);
    return { size: encoded ?? null, time: Math.max(1, mp * 0.6), facts: f };
  }
  const dur = s.dur ?? 0;
  const speed = num(p.options?.speed) ?? SPEED[p.to];
  if (p.cat === 'audio') {
    const lossySrc = s.kind === 'video' || !s.lossless;
    const kbps = p.predict.kbps ?? (lossySrc ? 820 : 760);
    const size = ((kbps * 1000) / 8) * dur + 40 * KB;
    f.push(['', p.to === 'wav' ? '16-bit PCM' : !p.lossy ? 'lossless' : `${kbps} kb/s${p.ext && p.ext !== p.to ? `, .${p.ext}` : ''}`]);
    const ceil = sourceCeil(s);
    if (!p.lossy) {
      if (lossySrc) {
        const srcCodec = s.kind === 'video' ? (s.audio?.codec ?? 'sound').split(' ')[0] : (SRC_LABEL[s.fmt] ?? s.fmt);
        f.push(['w', `No better than the ${srcCodec} it came from`]);
      }
      else f.push(['', 'Bit-exact']);
    } else {
      const cut = cutoff(p);
      f.push(['', `Keeps up to ${fmtKhz(Math.min(ceil, cut))} kHz${ceil < cut ? ' (all the source has)' : ''}`]);
    }
    if (s.kind === 'video') f.push(['', 'Sound only']);
    return { size, time: dur / (speed ?? 100) + 2, facts: f };
  }
  if (p.to === 'h264') {
    f.push(['', 'Plays in every browser']);
    f.push(['', '8-bit, 1920 px max']);
    const size = p.predict.kbps ? ((p.predict.kbps * 1000) / 8) * dur : s.size * 2.6;
    return { size, time: dur * 1.25, facts: f };
  }
  if (p.to === 'gif') {
    const sw = s.w ?? 1280;
    const sh = s.h ?? 720;
    const tw = Math.min(gifMaxWidth(p), sw);
    const th = Math.round((sh * tw) / sw);
    const fps = num(p.options?.fps) ?? 12;
    f.push(['', `${tw}×${th}, ${fps} fps`]);
    f.push(['', '256 colours']);
    f.push(['', 'No sound']);
    return { size: tw * th * fps * dur * 0.3, time: dur * 0.7 + 2, facts: f };
  }
  f.push(['', 'H.264, loops in the player']);
  f.push(['', 'Plays everywhere']);
  const size = p.predict.kbps && dur ? ((p.predict.kbps * 1000) / 8) * dur : s.size * 0.11;
  return { size, time: 3, facts: f };
}

export const timeText = (t: number) => (t < 60 ? `~${Math.max(1, Math.round(t))} s` : `~${fmtDur(t)}`);

/** Percent change against the original, with the bench's colour class and text. */
export function delta(size: number | null, orig: number): { cls: string; text: string } {
  if (size == null || !orig) return { cls: '', text: '' };
  const d = Math.round((size / orig - 1) * 100);
  return { cls: d <= -5 ? 'good' : d >= 5 ? 'bad' : 'same', text: d === 0 ? 'same' : (d > 0 ? '+' : '−') + Math.abs(d) + '%' };
}

export function outName(name: string, p: PairInfo): string {
  return name.replace(/\.[^.]+$/, '') + '.' + (p.ext || p.to);
}

/** The ref row's line: codec, or dimensions and megapixels. */
export function sourceLine(s: Source): string {
  if (s.codec) return s.codec;
  const w = s.w ?? 0;
  const h = s.h ?? 0;
  return `${w}×${h}, ${((w * h) / 1e6).toFixed(1)} MP`;
}

// ── synthetic samples (the mockup's, so every page has something to compare) ──

export interface Sample extends Source {
  draw?: 'photo' | 'screen' | 'logo' | 'gif';
  zoom?: [number, number];
  /** Shown on the hub's "Or try one of these". */
}

export const SAMPLES: Record<string, Sample> = {
  photo: {
    key: 'photo', name: 'harbour-dusk.png', kind: 'image', fmt: 'png', draw: 'photo',
    w: 1600, h: 1067, alpha: false, zoom: [0.62, 0.42], size: 0, sample: true,
  },
  photojpg: {
    key: 'photojpg', name: 'harbour-dusk.jpg', kind: 'image', fmt: 'jpeg', draw: 'photo',
    w: 1600, h: 1067, alpha: false, zoom: [0.62, 0.42], size: 0, sample: true,
  },
  photowebp: {
    key: 'photowebp', name: 'harbour-dusk.webp', kind: 'image', fmt: 'webp', draw: 'photo',
    w: 1600, h: 1067, alpha: false, zoom: [0.62, 0.42], size: 0, sample: true,
  },
  screen: {
    key: 'screen', name: 'settings-screen.png', kind: 'image', fmt: 'png', draw: 'screen',
    w: 1440, h: 900, alpha: false, zoom: [0.3, 0.3], size: 0, sample: true,
  },
  logo: {
    key: 'logo', name: 'team-badge.png', kind: 'image', fmt: 'png', draw: 'logo',
    w: 1024, h: 1024, alpha: true, zoom: [0.5, 0.35], size: 0, sample: true,
  },
  spinner: {
    key: 'spinner', name: 'build-passed.gif', kind: 'image', fmt: 'gif', draw: 'gif',
    w: 498, h: 280, alpha: false, zoom: [0.5, 0.5], size: 2.41 * MB, sample: true,
  },
  podcast: {
    key: 'podcast', name: 'episode-14-master.wav', kind: 'audio', fmt: 'wav', dur: 2712,
    size: 478.4 * MB, codec: 'PCM 16-bit, 44.1 kHz stereo', ceil: 22.05, lossless: true, sample: true,
  },
  song: {
    key: 'song', name: 'demo-mix-v3.flac', kind: 'audio', fmt: 'flac', dur: 252,
    size: 31.2 * MB, codec: 'FLAC 16-bit, 44.1 kHz stereo', ceil: 22.05, lossless: true, sample: true,
  },
  meeting: {
    key: 'meeting', name: 'team-sync-2026-10-27.mp4', kind: 'video', fmt: 'mp4', dur: 2320,
    size: 286 * MB, codec: 'H.264 1920×1080', w: 1920, h: 1080,
    audio: { codec: 'AAC 128 kb/s', ceil: 16 }, plain: true, sample: true,
  },
  hevc: {
    key: 'hevc', name: 'launch-demo-hevc10.mp4', kind: 'video', fmt: 'hevc', dur: 150,
    size: 26.8 * MB, codec: 'HEVC 10-bit 1920×1080', w: 1920, h: 1080,
    audio: { codec: 'AAC 64 kb/s', ceil: 14 }, sample: true,
  },
  screenrec: {
    key: 'screenrec', name: 'deploy-flow.mp4', kind: 'video', fmt: 'mp4', dur: 18,
    size: 3.1 * MB, codec: 'H.264 1280×720, 30 fps', w: 1280, h: 720,
    audio: null, plain: true, sample: true,
  },
  reaction: {
    key: 'reaction', name: 'build-passed.gif', kind: 'video', fmt: 'agif', dur: 4.2,
    size: 2.41 * MB, codec: 'GIF 498×280, 42 frames', w: 498, h: 280,
    audio: null, sample: true,
  },
};

/** The sample each category page puts on its bench, with the segmented control's labels. */
export const CAT_SAMPLES: Record<Category, [string, string][]> = {
  image: [['photo', 'Photo'], ['screen', 'Screenshot'], ['logo', 'Logo, transparent']],
  audio: [['podcast', 'Podcast WAV'], ['song', 'Music FLAC'], ['meeting', 'A video’s sound']],
  video: [['hevc', 'iPhone HEVC'], ['screenrec', 'Screen recording'], ['reaction', 'Animated GIF']],
};

/** The sample a pair page offers ("or try the sample …"). */
export function sampleFor(p: PairInfo): string {
  if (p.cat === 'image') return ({ png: 'photo', jpeg: 'photojpg', webp: 'photowebp', gif: 'spinner' } as Record<string, string>)[p.from] ?? 'photo';
  if (p.cat === 'audio') return p.from === 'mp4' || p.from === 'mov' ? 'meeting' : p.from === 'flac' ? 'song' : 'podcast';
  return p.to === 'h264' ? 'hevc' : p.to === 'mp4' ? 'reaction' : 'screenrec';
}

/** A sample as a fresh Source (its sizes may be filled in by the encode). */
export function sample(key: string): Sample {
  return { ...SAMPLES[key] };
}
