// What the bench holds for its pictures (paste#42): per source, the encodes (object URLs over
// blobs), the before/after URLs of sound and video, and the decoded canvas. A picked file's
// entries are freed when another file replaces it, the page resets, or the page goes away;
// the drawn samples stay while the page is open. Anything that finishes after the page went
// away is freed on arrival.
import type { Encodes } from './convert-media';

export interface UrlPair {
  a: string;
  b: string;
}

export function revoke(...urls: (string | null | undefined)[]): void {
  for (const u of new Set(urls)) if (u && u.startsWith('blob:')) URL.revokeObjectURL(u);
}

export function releaseEncodes(e: Encodes | undefined): void {
  if (!e) return;
  revoke(e.orig.url, ...Object.values(e.out).map((o) => o?.url));
}

/** Gives a canvas's backing store back (a 24 MP picture is ~96 MB of it). */
export function releaseCanvas(c: HTMLCanvasElement | undefined): void {
  if (!c) return;
  c.width = 0;
  c.height = 0;
}

/** The source key an av entry belongs to ("<source>:<target>"). */
const avSource = (k: string) => k.slice(0, k.lastIndexOf(':'));

export class MediaCache {
  enc: Record<string, Encodes> = {};
  av: Record<string, UrlPair> = {};
  pictures: Record<string, HTMLCanvasElement> = {};
  private closed = false;

  /** `changed` runs after every change, so the page can re-read the records. */
  constructor(private readonly changed: () => void = () => {}) {}

  get isClosed(): boolean {
    return this.closed;
  }

  putEnc(key: string, e: Encodes): boolean {
    if (this.closed) {
      releaseEncodes(e);
      return false;
    }
    if (this.enc[key] && this.enc[key] !== e) releaseEncodes(this.enc[key]);
    this.enc = { ...this.enc, [key]: e };
    this.changed();
    return true;
  }

  putAv(key: string, r: UrlPair): boolean {
    if (this.closed) {
      revoke(r.a, r.b);
      return false;
    }
    const old = this.av[key];
    if (old && old !== r) revoke(...[old.a, old.b].filter((u) => u !== r.a && u !== r.b));
    this.av = { ...this.av, [key]: r };
    this.changed();
    return true;
  }

  putPicture(key: string, c: HTMLCanvasElement): boolean {
    if (this.closed) {
      releaseCanvas(c);
      return false;
    }
    if (this.pictures[key] && this.pictures[key] !== c) releaseCanvas(this.pictures[key]);
    this.pictures = { ...this.pictures, [key]: c };
    this.changed();
    return true;
  }

  /** Frees every entry whose source `drop` names. */
  dropWhere(drop: (sourceKey: string) => boolean): void {
    const enc = { ...this.enc };
    const av = { ...this.av };
    const pictures = { ...this.pictures };
    let n = 0;
    for (const k of Object.keys(enc)) if (drop(k)) (releaseEncodes(enc[k]), delete enc[k], n++);
    for (const k of Object.keys(av)) if (drop(avSource(k))) (revoke(av[k].a, av[k].b), delete av[k], n++);
    for (const k of Object.keys(pictures)) if (drop(k)) (releaseCanvas(pictures[k]), delete pictures[k], n++);
    if (!n) return;
    this.enc = enc;
    this.av = av;
    this.pictures = pictures;
    this.changed();
  }

  /** Teardown: frees everything; later puts are freed on arrival. */
  close(): void {
    this.dropWhere(() => true);
    this.closed = true;
  }
}
