// Browser side of the convert pages (paste#42): what a picked file is, before any upload, and
// the pictures the bench compares. Images are decoded and really encoded here at each target's
// settings (canvas toBlob), which is where their predicted sizes come from. Sound gets a
// schematic spectrogram cut at each target's low-pass; video a frame of its own. The samples
// are drawn, never fetched: synthetic data only.
import { BMP } from 'image-size/types/bmp';
import { GIF } from 'image-size/types/gif';
import { HEIF } from 'image-size/types/heif';
import { JPG } from 'image-size/types/jpg';
import { PNG } from 'image-size/types/png';
import { TIFF } from 'image-size/types/tiff';
import { View } from 'image-size/types/view';
import { WEBP } from 'image-size/types/webp';
import type { Category, FormatCategory } from './convert-api';
import { moovOf, sniffFile } from './videoformat';
import { SRC_LABEL, codecName, type PairInfo } from '#lib/convert/catalog.ts';
import { quality, type Sample, type Source } from '#lib/convert/bench.ts';

export interface Encoded {
  blob: Blob;
  url: string;
  size: number;
}

/** A source's pictures: the original and one encode per image target. */
export interface Encodes {
  orig: Encoded;
  out: Record<string, Encoded | null>;
}

const MIME: Record<string, string> = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

function canvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

const toBlob = (c: HTMLCanvasElement, mime: string, q?: number) => new Promise<Blob | null>((res) => c.toBlob(res, mime, q));

async function encoded(c: HTMLCanvasElement, mime = 'image/png', q?: number): Promise<Encoded | null> {
  const b = await toBlob(c, mime, q);
  // A browser that cannot write the format hands back a PNG; its size would be a wrong prediction.
  if (!b || (mime !== 'image/png' && b.type !== mime)) return null;
  return { blob: b, url: URL.createObjectURL(b), size: b.size };
}

/** Encodes the picture at every image target's settings. JPEG has no alpha: drawn on white. */
export async function encodeTargets(c: HTMLCanvasElement, alpha: boolean, pairs: PairInfo[]): Promise<Record<string, Encoded | null>> {
  const out: Record<string, Encoded | null> = {};
  for (const p of pairs) {
    if (p.cat !== 'image' || out[p.to] !== undefined) continue;
    let cc = c;
    if (p.to === 'jpeg' && alpha) {
      cc = canvas(c.width, c.height);
      const g = cc.getContext('2d')!;
      g.fillStyle = '#fff';
      g.fillRect(0, 0, cc.width, cc.height);
      g.drawImage(c, 0, 0);
    }
    out[p.to] = MIME[p.to] ? await encoded(cc, MIME[p.to], p.lossy ? (quality(p) ?? 0.8) : undefined) : null;
  }
  return out;
}

// ── synthetic pictures ──

function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 4294967296;
  };
}

function drawPhoto(c: HTMLCanvasElement, w: number, h: number) {
  const g = c.getContext('2d')!;
  const r = rng(7);
  const gr = g.createLinearGradient(0, 0, 0, h * 0.62);
  gr.addColorStop(0, '#1b2546');
  gr.addColorStop(0.45, '#7a3b5e');
  gr.addColorStop(0.8, '#ef8a4c');
  gr.addColorStop(1, '#fcd08a');
  g.fillStyle = gr;
  g.fillRect(0, 0, w, h);
  const sun = g.createRadialGradient(w * 0.62, h * 0.55, 4, w * 0.62, h * 0.55, h * 0.3);
  sun.addColorStop(0, 'rgba(255,244,214,1)');
  sun.addColorStop(0.18, 'rgba(255,214,150,.9)');
  sun.addColorStop(1, 'rgba(255,170,100,0)');
  g.fillStyle = sun;
  g.fillRect(0, 0, w, h);
  for (let i = 0; i < 40; i++) {
    g.fillStyle = `rgba(255,${(180 + r() * 60) | 0},${(150 + r() * 60) | 0},${0.05 + r() * 0.08})`;
    g.beginPath();
    g.ellipse(r() * w, r() * h * 0.45, 80 + r() * 260, 6 + r() * 18, 0, 0, 7);
    g.fill();
  }
  const hill = (y0: number, amp: number, col: string) => {
    g.fillStyle = col;
    g.beginPath();
    g.moveTo(0, h);
    for (let x = 0; x <= w; x += 8) g.lineTo(x, y0 + Math.sin(x / 140 + amp) * 18 + Math.sin(x / 47) * 7 + (r() - 0.5) * 4);
    g.lineTo(w, h);
    g.fill();
  };
  hill(h * 0.55, 1, '#3c2a45');
  hill(h * 0.59, 3, '#241b31');
  g.fillStyle = '#16121f';
  g.fillRect(0, h * 0.62, w, h * 0.38);
  for (let i = 0; i < 260; i++) {
    const y = h * 0.62 + r() * h * 0.38;
    const d = (y - h * 0.62) / (h * 0.38);
    const x = w * 0.62 + (r() - 0.5) * (60 + d * 520);
    g.fillStyle = `rgba(255,${(190 + r() * 50) | 0},${(120 + r() * 60) | 0},${0.25 + r() * 0.5})`;
    g.fillRect(x, y, 10 + r() * 70 * (1 + d), 1.5 + d * 2.5);
  }
  g.fillStyle = '#0b0910';
  for (const [bx, by, s] of [[0.2, 0.7, 1], [0.33, 0.74, 0.7], [0.82, 0.69, 0.85]]) {
    const x = w * bx;
    const y = h * by;
    g.beginPath();
    g.moveTo(x - 90 * s, y);
    g.lineTo(x + 90 * s, y);
    g.lineTo(x + 70 * s, y + 22 * s);
    g.lineTo(x - 72 * s, y + 22 * s);
    g.fill();
    g.fillRect(x - 2 * s, y - 150 * s, 4 * s, 150 * s);
    g.beginPath();
    g.moveTo(x + 2 * s, y - 145 * s);
    g.lineTo(x + 70 * s, y - 12 * s);
    g.lineTo(x + 2 * s, y - 12 * s);
    g.fill();
  }
  const id = g.getImageData(0, 0, w, h);
  const d = id.data;
  for (let i = 0; i < d.length; i += 4) {
    const n = (r() - 0.5) * 16;
    d[i] += n;
    d[i + 1] += n;
    d[i + 2] += n;
  }
  g.putImageData(id, 0, 0);
}

function drawScreen(c: HTMLCanvasElement, w: number, h: number) {
  const g = c.getContext('2d')!;
  g.fillStyle = '#fbfaf7';
  g.fillRect(0, 0, w, h);
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, w, 64);
  g.fillStyle = '#efece4';
  g.fillRect(0, 64, w, 2);
  g.fillStyle = '#c14a1f';
  g.fillRect(28, 20, 26, 26);
  g.fillStyle = '#fff';
  g.font = 'bold 17px monospace';
  g.fillText('p', 36, 39);
  g.fillStyle = '#15130f';
  g.font = '600 20px Georgia, serif';
  g.fillText('paste', 64, 40);
  g.fillStyle = '#f3f0e8';
  g.fillRect(0, 66, 330, h);
  g.fillStyle = '#e7e3da';
  g.fillRect(330, 66, 1, h);
  const lbl = ['VISIBILITY', 'EXPIRES', 'SYNTAX', 'SHORT LINK'];
  const val = ['Unlisted', 'Permanent', 'Markdown', 'zRjDtXmQ'];
  g.font = '600 12px sans-serif';
  lbl.forEach((t, i) => {
    g.fillStyle = '#9a948a';
    g.fillText(t, 28, 120 + i * 150);
    g.fillStyle = '#fff';
    g.fillRect(24, 136 + i * 150, 282, 52);
    g.strokeStyle = '#e7e3da';
    g.strokeRect(24.5, 136.5 + i * 150, 281, 51);
    g.fillStyle = '#15130f';
    g.font = '15px sans-serif';
    g.fillText(val[i], 40, 168 + i * 150);
    g.font = '600 12px sans-serif';
  });
  g.fillStyle = '#15130f';
  g.font = '600 34px Georgia, serif';
  g.fillText('Release notes, week 44', 380, 140);
  g.font = '16px sans-serif';
  const words = 'The converter now keeps the original next to every copy so that both stay downloadable and nothing is ever replaced in place'.split(' ');
  for (let l = 0; l < 14; l++) {
    g.fillStyle = l % 5 === 4 ? '#c14a1f' : '#3a362f';
    let line = '';
    for (let k = 0; k < 9; k++) line += words[(l * 7 + k) % words.length] + ' ';
    g.fillText(line, 380, 200 + l * 30);
  }
  g.fillStyle = '#c14a1f';
  g.fillRect(w - 230, 92, 180, 42);
  g.fillStyle = '#fff';
  g.font = '600 15px sans-serif';
  g.fillText('Save changes', w - 196, 119);
  g.fillStyle = '#f3f0e8';
  g.fillRect(380, 640, 980, 180);
  g.fillStyle = '#1a1814';
  g.font = '14px monospace';
  ['$ curl -F file=@harbour-dusk.png \\', '    -F convert=webp https://paste.example/api/pastes', '{"id":"k3Vq9tRb","files":["harbour-dusk.png","harbour-dusk.webp"]}'].forEach((t, i) =>
    g.fillText(t, 400, 680 + i * 30),
  );
}

function drawLogo(c: HTMLCanvasElement, w: number, h: number) {
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, w, h);
  const cx = w / 2;
  const cy = h / 2;
  const gr = g.createRadialGradient(cx - 120, cy - 160, 40, cx, cy, 420);
  gr.addColorStop(0, '#f08a5c');
  gr.addColorStop(1, '#a8361a');
  g.shadowColor = 'rgba(0,0,0,.35)';
  g.shadowBlur = 40;
  g.shadowOffsetY = 14;
  g.fillStyle = gr;
  g.beginPath();
  g.arc(cx, cy, 380, 0, 7);
  g.fill();
  g.shadowColor = 'transparent';
  g.strokeStyle = 'rgba(255,255,255,.85)';
  g.lineWidth = 14;
  g.beginPath();
  g.arc(cx, cy, 330, 0, 7);
  g.stroke();
  g.fillStyle = '#fff';
  g.font = 'bold 420px Georgia, serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText('p', cx, cy - 20);
  g.font = '600 52px sans-serif';
  g.fillText('TEAM', cx, cy + 250);
}

function drawGif(c: HTMLCanvasElement, w: number, h: number) {
  const g = c.getContext('2d')!;
  const pal = ['#1f6f3f', '#2f9a57', '#58c27d', '#ffffff', '#0f3d22'];
  g.fillStyle = pal[0];
  g.fillRect(0, 0, w, h);
  for (let i = 0; i < 12; i++) {
    g.fillStyle = pal[i % 2 ? 1 : 4];
    g.fillRect((i * w) / 12, 0, w / 24, h);
  }
  g.fillStyle = pal[3];
  g.beginPath();
  g.arc(w / 2, h / 2 - 10, 70 * (w / 498), 0, 7);
  g.fill();
  const k = w / 498;
  g.strokeStyle = pal[0];
  g.lineWidth = 18 * k;
  g.lineCap = 'round';
  g.beginPath();
  g.moveTo(w / 2 - 32 * k, h / 2 - 10);
  g.lineTo(w / 2 - 6 * k, h / 2 + 14 * k);
  g.lineTo(w / 2 + 36 * k, h / 2 - 32 * k);
  g.stroke();
  g.fillStyle = pal[3];
  g.font = `bold ${Math.round(30 * k)}px sans-serif`;
  g.textAlign = 'center';
  g.fillText('BUILD PASSED', w / 2, h - 34 * k);
}

function drawBars(c: HTMLCanvasElement, w: number, h: number) {
  const g = c.getContext('2d')!;
  const cols = ['#ff1a00', '#00e600', '#fff200', '#0010ff', '#ff00ff', '#00e5ff'];
  cols.forEach((col, i) => {
    g.fillStyle = col;
    g.fillRect((i * w) / 6, 0, w / 6 + 1, h);
  });
  const gr = g.createLinearGradient(0, 0, w, 0);
  gr.addColorStop(0, 'rgba(255,255,255,.0)');
  gr.addColorStop(0.5, 'rgba(255,255,255,.85)');
  gr.addColorStop(1, 'rgba(0,0,0,.6)');
  g.strokeStyle = gr;
  g.lineWidth = h * 0.03;
  g.beginPath();
  g.moveTo(0, h * 0.06);
  g.lineTo(w, h * 0.46);
  g.stroke();
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 14; x++) {
      if ((x + y) % 2) continue;
      g.fillStyle = `rgba(${x * 18},${y * 30},255,.8)`;
      g.fillRect(w * 0.6 + x * w * 0.018, h * 0.62 + y * h * 0.03, w * 0.018, h * 0.03);
    }
  g.fillStyle = '#111';
  g.fillRect(8, h - 8 - h * 0.05, w * 0.12, h * 0.05);
  g.fillStyle = '#ff0';
  g.font = `${Math.round(h * 0.03)}px monospace`;
  g.fillText('00:00:42.12', 14, h - 8 - h * 0.012);
}

/**
 * A schematic spectrogram: x = time, y = 0–22 kHz (top = high). Everything above `ceil` kHz is
 * dark, which is what a low-pass at that frequency removes. Drawn, not measured.
 */
export function drawSpectro(c: HTMLCanvasElement, ceil: number, opts: { music?: boolean; smear?: boolean } = {}) {
  const w = c.width;
  const h = c.height;
  const g = c.getContext('2d')!;
  const r = rng(11);
  const img = g.createImageData(w, h);
  const d = img.data;
  const music = !!opts.music;
  const env: number[] = [];
  for (let x = 0; x < w; x++) env[x] = music ? 0.75 + 0.25 * Math.sin(x / 9) : Math.sin(x / 23) > -0.2 ? 0.55 + 0.45 * Math.abs(Math.sin(x / 7.3)) : 0.12;
  for (let y = 0; y < h; y++) {
    const f = (1 - y / h) * 22.05;
    const fall = Math.exp(-f / (music ? 7.5 : 4.2));
    for (let x = 0; x < w; x++) {
      let v = env[x] * fall * (0.65 + 0.35 * r());
      if (!music && f < 4) v *= 0.7 + 0.6 * Math.abs(Math.sin(f * 9 + x / 30));
      if (music && Math.abs(Math.sin(f * 2.1)) > 0.97) v *= 1.8;
      if (f > ceil) v = r() * 0.008;
      if (opts.smear && f > ceil - 4) v *= 0.75 + 0.25 * Math.sin(x / 3);
      v = Math.min(1, v * 1.5 + 0.02);
      const i = (y * w + x) * 4;
      d[i] = 255 * Math.min(1, v * 2.2);
      d[i + 1] = 255 * Math.max(0, v * 1.6 - 0.45);
      d[i + 2] = 60 + 140 * Math.max(0, 0.6 - v);
      d[i + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  g.fillStyle = 'rgba(255,255,255,.5)';
  g.font = '11px sans-serif';
  g.textAlign = 'right';
  for (const k of [20, 15, 10, 5]) {
    const y = (1 - k / 22.05) * h;
    g.fillRect(w - 6, y, 6, 1);
    g.fillText(k + ' kHz', w - 9, y + 4);
  }
}

/** The frame scaled to the GIF's width and reduced to a 216-colour ordered-dither palette. */
export function quantGif(src: HTMLCanvasElement, tw: number): HTMLCanvasElement {
  const th = Math.round((src.height * tw) / src.width);
  const a = canvas(tw, th);
  const ga = a.getContext('2d')!;
  ga.drawImage(src, 0, 0, a.width, a.height);
  const id = ga.getImageData(0, 0, a.width, a.height);
  const d = id.data;
  const B = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];
  for (let y = 0; y < a.height; y++)
    for (let x = 0; x < a.width; x++) {
      const i = (y * a.width + x) * 4;
      const t = (B[y % 4][x % 4] / 16 - 0.5) * 51;
      for (let k = 0; k < 3; k++) d[i + k] = Math.round(Math.max(0, Math.min(255, d[i + k] + t)) / 51) * 51;
    }
  ga.putImageData(id, 0, 0);
  return a;
}

/** A sample's picture at full size (images) or preview size (video frames). */
export function sampleCanvas(s: Sample): HTMLCanvasElement {
  if (s.kind === 'image' && s.draw) {
    const c = canvas(s.w!, s.h!);
    ({ photo: drawPhoto, screen: drawScreen, logo: drawLogo, gif: drawGif })[s.draw](c, c.width, c.height);
    return c;
  }
  const W = 960;
  const c = canvas(W, (W * (s.h ?? 9)) / (s.w ?? 16));
  if (s.fmt === 'agif') drawGif(c, c.width, c.height);
  else drawBars(c, c.width, c.height);
  return c;
}

/** A sample drawn, saved in its own format (the "original"), and encoded at every target. */
export async function encodeSample(s: Sample, pairs: PairInfo[]): Promise<{ picture: HTMLCanvasElement; enc: Encodes }> {
  const c = sampleCanvas(s);
  const q = s.fmt === 'jpeg' ? 0.92 : s.fmt === 'webp' ? 0.9 : undefined;
  const orig = (await encoded(c, MIME[s.fmt] ?? 'image/png', q)) ?? (await encoded(c))!;
  // The GIF sample is drawn, not animated: its size is the 42-frame file it stands for.
  if (s.size) orig.size = s.size;
  const out = await encodeTargets(c, !!s.alpha, pairs.filter((p) => p.from === s.fmt));
  return { picture: c, enc: { orig, out } };
}

/** A picked image: the file is the original; the targets are encoded from its pixels. */
export async function encodeFile(blob: Blob, picture: HTMLCanvasElement, alpha: boolean, fmt: string, pairs: PairInfo[]): Promise<Encodes> {
  const orig = { blob, url: URL.createObjectURL(blob), size: blob.size };
  return { orig, out: await encodeTargets(picture, alpha, pairs.filter((p) => p.from === fmt)) };
}

export async function canvasUrl(c: HTMLCanvasElement): Promise<string> {
  return (await encoded(c))!.url;
}

/** The two sides of a sound's split: the source's band, and what the target keeps of it. */
export async function spectroPair(ceil: number, kept: number, lossy: boolean, music: boolean): Promise<{ a: string; b: string }> {
  const ca = canvas(800, 260);
  drawSpectro(ca, ceil, { music });
  const cb = canvas(800, 260);
  drawSpectro(cb, kept, { music, smear: lossy });
  return { a: await canvasUrl(ca), b: await canvasUrl(cb) };
}

// ── what a picked file is ──

const IMG_EXT: Record<string, string> = { png: 'png', jpg: 'jpeg', jpeg: 'jpeg', webp: 'webp', gif: 'gif', heic: 'heic', heif: 'heic', avif: 'avif', tif: 'tiff', tiff: 'tiff', bmp: 'bmp' };
const AUD_EXT: Record<string, string> = { wav: 'wav', flac: 'flac', mp3: 'mp3', m4a: 'm4a', aac: 'm4a', opus: 'opus', ogg: 'opus', oga: 'opus' };
const VID_EXT: Record<string, string> = { mp4: 'mp4', m4v: 'mp4', mov: 'mov', webm: 'webm', mkv: 'mkv' };

export function extOf(name: string): string {
  const m = /\.([^.]+)$/.exec(name);
  return m ? m[1].toLowerCase() : '';
}

/** The kind a file is, from its name and type: image, audio or video. */
export function kindOf(name: string, type: string): Category | null {
  const e = extOf(name);
  if (IMG_EXT[e] || type.startsWith('image/')) return 'image';
  if (AUD_EXT[e] || type.startsWith('audio/')) return 'audio';
  if (VID_EXT[e] || type.startsWith('video/')) return 'video';
  return null;
}

const IMAGE_PARSERS = [PNG, GIF, WEBP, JPG, HEIF, TIFF, BMP];

/** Width and height from an image's header, without decoding it. */
export function imageSize(b: Uint8Array): { w: number; h: number } | null {
  if (b.length === 0) return null;
  try {
    const view = View.from(b);
    for (const parser of IMAGE_PARSERS) {
      if (!parser.validate(view)) continue;
      const res = parser.calculate(view);
      if (!res.width || !res.height) return null;
      return res.orientation && res.orientation >= 5
        ? { w: res.height, h: res.width }
        : { w: res.width, h: res.height };
    }
    return null;
  } catch {
    return null;
  }
}

/** True when any pixel of the picture is not fully opaque (checked on a small copy). */
function hasAlpha(img: CanvasImageSource, w: number, h: number): boolean {
  const k = Math.min(1, 256 / Math.max(w, h));
  const c = canvas(w * k, h * k);
  const g = c.getContext('2d', { willReadFrequently: true })!;
  g.drawImage(img, 0, 0, c.width, c.height);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 255) return true;
  return false;
}

/** Decodes an image to a canvas at its own size; null when this browser cannot read it. */
export async function decodeImage(blob: Blob): Promise<{ c: HTMLCanvasElement; alpha: boolean } | null> {
  try {
    const bmp = await createImageBitmap(blob);
    const c = canvas(bmp.width, bmp.height);
    c.getContext('2d')!.drawImage(bmp, 0, 0);
    const alpha = hasAlpha(bmp, bmp.width, bmp.height);
    bmp.close();
    return { c, alpha };
  } catch {
    return null;
  }
}

export interface Mp4Facts {
  dur?: number;
  w?: number;
  h?: number;
  /** Sample entry of the sound track (mp4a, Opus, ac-3…); null = no sound track. */
  audio: string | null;
}

const u32 = (b: Uint8Array, o: number) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
const fourcc = (b: Uint8Array, o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

function* boxes(b: Uint8Array, start: number, end: number): Generator<[string, number, number]> {
  let o = start;
  while (o + 8 <= end) {
    const len = u32(b, o);
    if (len < 8 || o + len > end) return;
    yield [fourcc(b, o + 4), o + 8, o + len];
    o += len;
  }
}
const child = (b: Uint8Array, s: number, e: number, t: string) => {
  for (const x of boxes(b, s, e)) if (x[0] === t) return x;
  return null;
};

/** Duration, picture size and sound track of an MP4/QuickTime file, from its moov box. */
export async function mp4Facts(file: Blob): Promise<Mp4Facts | null> {
  let moov: Uint8Array | null = null;
  try {
    moov = await moovOf(async (o, n) => new Uint8Array(await file.slice(o, o + n).arrayBuffer()), file.size);
  } catch {
    /* unreadable or non-MP4 file: return null */
  }
  if (!moov) return null;
  const f: Mp4Facts = { audio: null };
  const mvhd = child(moov, 0, moov.length, 'mvhd');
  if (mvhd) {
    const [, s] = mvhd;
    const v1 = moov[s] === 1;
    const scale = u32(moov, s + (v1 ? 20 : 12));
    const dur = v1 ? u32(moov, s + 24) * 2 ** 32 + u32(moov, s + 28) : u32(moov, s + 16);
    if (scale) f.dur = dur / scale;
  }
  for (const [t, s, e] of boxes(moov, 0, moov.length)) {
    if (t !== 'trak') continue;
    const mdia = child(moov, s, e, 'mdia');
    const hdlr = mdia && child(moov, mdia[1], mdia[2], 'hdlr');
    const kind = hdlr ? fourcc(moov, hdlr[1] + 8) : '';
    if (kind === 'vide') {
      const tkhd = child(moov, s, e, 'tkhd');
      if (tkhd) {
        f.w = u32(moov, tkhd[2] - 8) / 65536;
        f.h = u32(moov, tkhd[2] - 4) / 65536;
      }
    } else if (kind === 'soun' && mdia) {
      const minf = child(moov, mdia[1], mdia[2], 'minf');
      const stbl = minf && child(moov, minf[1], minf[2], 'stbl');
      const stsd = stbl && child(moov, stbl[1], stbl[2], 'stsd');
      f.audio = stsd && stsd[1] + 16 <= stsd[2] ? fourcc(moov, stsd[1] + 12) : 'sound';
    }
  }
  return f;
}

const SOUND: Record<string, string> = { mp4a: 'AAC', Opus: 'Opus', 'ac-3': 'AC-3', 'ec-3': 'E-AC-3', alac: 'ALAC', lpcm: 'PCM', sowt: 'PCM', twos: 'PCM', '.mp3': 'MP3' };

/** Duration from the media element's metadata; null when the browser cannot read it. */
export function mediaDuration(src: string, kind: 'audio' | 'video'): Promise<number | null> {
  return new Promise((res) => {
    const el = document.createElement(kind);
    el.preload = 'metadata';
    const done = (v: number | null) => {
      clearTimeout(t);
      el.removeAttribute('src');
      el.load();
      res(v);
    };
    const t = setTimeout(() => done(null), 5000);
    el.onloadedmetadata = () => done(Number.isFinite(el.duration) ? el.duration : null);
    el.onerror = () => done(null);
    el.src = src;
  });
}

/** One frame of a video, drawn at most 960 wide; null when this browser cannot decode it. */
export function videoFrame(src: string): Promise<HTMLCanvasElement | null> {
  return new Promise((res) => {
    const v = document.createElement('video');
    v.muted = true;
    v.preload = 'auto';
    v.playsInline = true;
    const done = (c: HTMLCanvasElement | null) => {
      clearTimeout(t);
      v.removeAttribute('src');
      v.load();
      res(c);
    };
    const t = setTimeout(() => done(null), 6000);
    v.onloadedmetadata = () => {
      v.currentTime = Math.min(1, (v.duration || 0) / 2);
    };
    v.onseeked = () => {
      if (!v.videoWidth) return done(null);
      const k = Math.min(1, 960 / v.videoWidth);
      const c = canvas(v.videoWidth * k, v.videoHeight * k);
      c.getContext('2d')!.drawImage(v, 0, 0, c.width, c.height);
      done(c);
    };
    v.onerror = () => done(null);
    v.src = src;
  });
}

/** The categories' accepted source formats, worded: "PNG, JPEG, WebP and GIF". */
export function accepted(cat: FormatCategory | undefined): string {
  const xs = [...new Set((cat?.pairs ?? []).map((p) => (p.from === 'jpg' ? 'jpeg' : p.from)))].map((x) => SRC_LABEL[x] ?? x.toUpperCase());
  return xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;
}

export interface Read {
  src: Source;
  /** The decoded picture (images) or a frame (video), for the split. */
  picture: HTMLCanvasElement | null;
  /** The file itself, when the page holds the bytes. */
  blob: Blob | null;
}

/**
 * What a file is: its format, size, dimensions or duration, and whether the server would take
 * it. `want` is the category the page is about (a GIF on a video page is an animation).
 * Nothing is uploaded.
 */
export async function readFile(file: Blob, name: string, cats: FormatCategory[], want: Category | null, url?: string): Promise<Read> {
  const e = extOf(name);
  const kind = kindOf(name, file.type) ?? want ?? 'image';
  const cat = cats.find((c) => c.id === kind);
  const key = 'f' + Math.random().toString(36).slice(2, 9);
  const base: Source = { key, name, kind, fmt: e, size: file.size };
  const froms = new Set((cat?.pairs ?? []).map((p) => (p.from === 'jpg' ? 'jpeg' : p.from)));
  const typeRefusal = (label: string): Read => ({
    src: { ...base, refuse: { kind: 'type', label, accepted: accepted(cat) } },
    picture: null,
    blob: null,
  });
  const sizeRefusal = (s: Source, extra: Partial<Extract<Source['refuse'], { kind: 'size' }>>): Source => ({
    ...s,
    refuse: { kind: 'size', bytes: s.size, maxBytes: cat!.caps.maxBytes, cat: kind, ...extra },
  });

  if (kind === 'image') {
    const fmt = IMG_EXT[e] ?? (file.type.split('/')[1] || e);
    const label = SRC_LABEL[fmt] ?? fmt.toUpperCase();
    if (fmt === 'gif' && want === 'video') return readVideoGif(file, name, cats, url);
    if (!cat || !froms.has(fmt)) return typeRefusal(label);
    const head = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
    const dims = imageSize(head);
    let s: Source = { ...base, fmt, w: dims?.w, h: dims?.h };
    const px = dims ? dims.w * dims.h : 0;
    if (file.size > cat.caps.maxBytes || (cat.caps.maxPixels && px > cat.caps.maxPixels))
      return { src: sizeRefusal(s, { pixels: px || undefined, maxPixels: cat.caps.maxPixels }), picture: null, blob: null };
    const dec = await decodeImage(file);
    // The server takes it (froms has it) even if this browser cannot draw it, e.g. HEIC outside
    // Safari (Mozilla bug 1402293): still convertible, only without a preview.
    if (!dec) return { src: { ...s, noPreview: true }, picture: null, blob: file };
    s = { ...s, w: dec.c.width, h: dec.c.height, alpha: dec.alpha };
    return { src: s, picture: dec.c, blob: file };
  }

  if (kind === 'audio') {
    const fmt = AUD_EXT[e] ?? e;
    if (!cat) return typeRefusal(SRC_LABEL[fmt] ?? fmt.toUpperCase());
    const known = await withUrl(file, url, (u) => mediaDuration(u, 'audio'));
    // An estimate keeps the bench going but never refuses: the server probes the real length.
    const dur = known ?? file.size / 16000;
    const lossless = fmt === 'wav' || fmt === 'flac';
    const label = SRC_LABEL[fmt] ?? fmt.toUpperCase();
    let s: Source = { ...base, fmt, dur, lossless, ceil: lossless ? 22.05 : 16, codec: lossless ? `${label}, lossless` : label };
    // 'audio' pairs take any sound the server's ffmpeg decodes.
    if (!froms.has(fmt) && !froms.has('audio')) return typeRefusal(label);
    if (file.size > cat.caps.maxBytes || (cat.caps.maxSeconds && known != null && known > cat.caps.maxSeconds))
      s = sizeRefusal(s, { seconds: known ?? undefined, maxSeconds: cat.caps.maxSeconds });
    return { src: s, picture: null, blob: s.refuse ? null : file };
  }

  // video
  const vcat = cats.find((c) => c.id === 'video');
  if (!vcat?.pairs.length) return typeRefusal(SRC_LABEL[VID_EXT[e] ?? e] ?? (e.toUpperCase() || 'This video'));
  // Only MP4 and QuickTime are read here; other containers go to the server as they are.
  const container = VID_EXT[e] ?? 'mp4';
  const [sn, facts] = await Promise.all([sniffFile(file), mp4Facts(file)]);
  const dur = facts?.dur ?? (await withUrl(file, url, (u) => mediaDuration(u, 'video'))) ?? undefined;
  const codec = sn ? codecName(sn.codec) : 'Video';
  const deep = sn?.bitDepth && sn.bitDepth > 8 ? ` ${sn.bitDepth}-bit` : '';
  const dims = facts?.w ? ` ${Math.round(facts.w)}×${Math.round(facts.h!)}` : '';
  const plain = !!sn && sn.codec === 'h264' && !deep && sn.profileIdc !== 122 && sn.profileIdc !== 244;
  const sound = facts ? (facts.audio ? { codec: SOUND[facts.audio] ?? facts.audio, ceil: 16 } : null) : undefined;
  let s: Source = {
    ...base,
    kind: 'video',
    fmt: plain ? container : 'hevc',
    dur,
    w: facts?.w ? Math.round(facts.w) : undefined,
    h: facts?.h ? Math.round(facts.h) : undefined,
    codec: `${codec}${deep}${dims}`,
    audio: sound,
    plain,
  };
  if (!plain && container === 'mov') s.fmt = 'mov';
  const max = vcat?.caps.maxBytes ?? Infinity;
  if (file.size > max || (vcat?.caps.maxSeconds && dur && dur > vcat.caps.maxSeconds))
    s = { ...s, refuse: { kind: 'size', bytes: file.size, maxBytes: max, seconds: dur, maxSeconds: vcat?.caps.maxSeconds, cat: 'video' } };
  const picture = s.refuse ? null : await withUrl(file, url, videoFrame);
  return { src: s, picture, blob: s.refuse ? null : file };
}

/** Runs `use` on the file's URL: the paste's own when given, else an object URL revoked afterwards. */
async function withUrl<T>(file: Blob, url: string | undefined, use: (u: string) => Promise<T>): Promise<T> {
  if (url) return use(url);
  const u = URL.createObjectURL(file);
  try {
    return await use(u);
  } finally {
    URL.revokeObjectURL(u);
  }
}

/**
 * Fetches at most `max` bytes: null as soon as the declared length or the bytes read pass it,
 * the rest of the body never downloaded.
 */
export async function fetchCapped(url: string, max: number, f: typeof fetch = fetch, signal?: AbortSignal): Promise<Blob | null> {
  const ac = new AbortController();
  const stop = () => ac.abort();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const res = await f(url, { signal: ac.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const declared = Number(res.headers.get('content-length'));
    const type = res.headers.get('content-type') ?? '';
    if (declared > max) {
      ac.abort();
      return null;
    }
    if (!res.body) return await res.blob();
    const reader = res.body.getReader();
    const parts: Uint8Array[] = [];
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > max) {
        await reader.cancel().catch(() => { /* stream already closed or aborted */ });
        ac.abort();
        return null;
      }
      parts.push(value);
    }
    return new Blob(parts as BlobPart[], { type });
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

export interface PasteImage {
  label: string;
  size: number;
  url: string;
  /** Pixel size when the picker already knows it (its thumbnail loaded). */
  w?: number;
  h?: number;
}

/**
 * One of the caller's paste images for the bench: refused on its listed size and pixels before
 * anything is fetched, then fetched no further than the cap, then read like a picked file.
 */
export async function readPasteImage(p: PasteImage, cats: FormatCategory[], want: Category | null, f: typeof fetch = fetch): Promise<Read> {
  const e = extOf(p.label);
  const fmt = IMG_EXT[e] ?? e;
  const asVideo = fmt === 'gif' && want === 'video';
  const cat = cats.find((c) => c.id === (asVideo ? 'video' : 'image'));
  const src: Source = { key: 'f' + Math.random().toString(36).slice(2, 9), name: p.label, kind: asVideo ? 'video' : 'image', fmt: asVideo ? 'agif' : fmt, size: p.size, w: p.w, h: p.h };
  const refuse = (pixels?: number, bytes = p.size): Read => ({
    src: { ...src, size: bytes, refuse: { kind: 'size', bytes, maxBytes: cat!.caps.maxBytes, cat: cat!.id, pixels, maxPixels: cat!.caps.maxPixels } },
    picture: null,
    blob: null,
  });
  if (cat) {
    const px = p.w && p.h ? p.w * p.h : 0;
    if (p.size > cat.caps.maxBytes) return refuse(px || undefined);
    if (!asVideo && cat.caps.maxPixels && px > cat.caps.maxPixels) return refuse(px);
  }
  const blob = await fetchCapped(p.url, cat?.caps.maxBytes ?? Infinity, f);
  // Longer than listed: it passed the cap while downloading.
  if (!blob) return refuse(undefined, Math.max(p.size, cat!.caps.maxBytes + 1));
  return readFile(blob, p.label, cats, want, p.url);
}

async function readVideoGif(file: Blob, name: string, cats: FormatCategory[], url?: string): Promise<Read> {
  const vcat = cats.find((c) => c.id === 'video');
  const head = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
  const dims = imageSize(head);
  const dec = await decodeImage(file);
  const s: Source = {
    key: 'f' + Math.random().toString(36).slice(2, 9),
    name,
    kind: 'video',
    fmt: 'agif',
    size: file.size,
    w: dims?.w,
    h: dims?.h,
    codec: dims ? `GIF ${dims.w}×${dims.h}` : 'GIF',
    audio: null,
  };
  void url;
  if (vcat && file.size > vcat.caps.maxBytes) s.refuse = { kind: 'size', bytes: file.size, maxBytes: vcat.caps.maxBytes, cat: 'video' };
  return { src: s, picture: dec?.c ?? null, blob: s.refuse ? null : file };
}


/** The frame shown for a video this browser cannot decode (HEVC in many browsers): its size, its codec. */
export function placeholderFrame(w: number, h: number, label: string): HTMLCanvasElement {
  const W = 960;
  const c = canvas(W, (W * (h || 9)) / (w || 16));
  const g = c.getContext('2d')!;
  g.fillStyle = '#1d1b18';
  g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = 'rgba(255,255,255,.55)';
  g.font = `${Math.round(c.height * 0.045)}px sans-serif`;
  g.textAlign = 'center';
  g.fillText(label, c.width / 2, c.height / 2 - c.height * 0.02);
  g.fillStyle = 'rgba(255,255,255,.35)';
  g.font = `${Math.round(c.height * 0.035)}px sans-serif`;
  g.fillText('This browser cannot show this video’s picture.', c.width / 2, c.height / 2 + c.height * 0.06);
  return c;
}
