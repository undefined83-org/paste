// paste#42, the bench's browser half after the !74 review: following a job (one request pair at
// a time, backoff, 401, abort, teardown), cancel recovery, the queue-full refresh, memory the
// page lets go of, HEIC in a browser that cannot draw it, the paste-file size check before any
// download, and the picker as a native modal. Node has no DOM: the few DOM objects used are
// small fakes; URLs are Node's real blob: URLs.
import fs from 'node:fs';
import path from 'node:path';
import { resolveObjectURL } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConvertError, type Formats, type Job, type Queue, type QueueRow } from './convert-api';
import { Follower, hasRoom, myJobs, type FollowApi, type FollowView } from './convert-follow';
import { MediaCache } from './convert-cache';
import { fetchCapped, imageSize, readFile, readPasteImage, type Encodes } from './convert-media';
import { modalDialog } from './modal-dialog';
import { MAX_WAITING } from '#lib/convert/catalog.ts';

const FORMATS: Formats = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../test/fixtures/convert-formats.json'), 'utf8'));
const MB = 1024 * 1024;

const job = (state: Job['state'], extra: Partial<Job> = {}): Job => ({ id: 'j1', pasteId: 'p1', source: '', to: 'webp', state, progress: 0, ...extra });
const mine = (n: number): QueueRow[] => Array.from({ length: n }, (_, i) => ({ jobId: 'w' + i, from: 'png', to: 'webp', mine: true, position: i + 1 }));
const line = (waitingMine: number): Queue => ({ waiting: mine(waitingMine), ended: [] });
/** The caller's own job running, plus `waitingMine` of theirs waiting. */
const running = (waitingMine: number, theirs = true): Queue => ({
  running: { jobId: 'r0', from: 'png', to: 'webp', mine: theirs, progress: 0.4 },
  waiting: mine(waitingMine),
  ended: [],
});
const never = <T>() => new Promise<T>(() => {});

function rig(api: Partial<FollowApi>) {
  const calls = { job: [] as number[], queue: [] as number[] };
  const signals: AbortSignal[] = [];
  const full: FollowApi = {
    getJob: vi.fn(async (id: string, s?: AbortSignal) => {
      calls.job.push(Date.now());
      if (s) signals.push(s);
      return api.getJob ? api.getJob(id, s) : job('running');
    }),
    getQueue: vi.fn(async (s?: AbortSignal) => {
      calls.queue.push(Date.now());
      return api.getQueue ? api.getQueue(s) : line(0);
    }),
    cancelJob: vi.fn(async (id: string) => (api.cancelJob ? api.cancelJob(id) : undefined)),
  };
  const view: FollowView = { job: vi.fn(), queue: vi.fn(), gone: vi.fn(), signedOut: vi.fn(), cancelled: vi.fn(), cancelFailed: vi.fn() };
  return { f: new Follower(full, view), api: full, view, calls, signals };
}

describe('following a job (review item 3)', () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  it('sends the next job + line pair only after the last one answered', async () => {
    const { f, calls } = rig({ getJob: () => never() });
    f.follow('j1');
    await vi.advanceTimersByTimeAsync(10_000);
    // An interval would have fired ten pairs into a server that never answered the first.
    expect(calls.job).toHaveLength(1);
  });

  it('backs off on errors, doubling to a cap', async () => {
    const { f, calls } = rig({ getJob: () => Promise.reject(new ConvertError(502, 'bad gateway')) });
    f.follow('j1');
    await vi.advanceTimersByTimeAsync(120_000);
    const gaps = calls.job.map((t, i) => t - (calls.job[i - 1] ?? 0));
    expect(gaps.slice(0, 6)).toEqual([1000, 2000, 4000, 8000, 16000, 30000]);
    expect(Math.max(...gaps)).toBe(30000);
    f.stop();
  });

  it('a 401 stops following and says so; nothing is retried', async () => {
    const { f, calls, view } = rig({ getJob: () => Promise.reject(new ConvertError(401, 'sign in')) });
    f.follow('j1');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls.job).toHaveLength(1);
    expect(view.signedOut).toHaveBeenCalledOnce();
  });

  it('a 404 ends it as gone; an ended job ends it too', async () => {
    const a = rig({ getJob: () => Promise.reject(new ConvertError(404, 'no such job')) });
    a.f.follow('j1');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(a.calls.job).toHaveLength(1);
    expect(a.view.gone).toHaveBeenCalledOnce();
    const b = rig({ getJob: async () => job('done') });
    b.f.follow('j1');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(b.calls.job).toHaveLength(1);
    expect(b.view.job).toHaveBeenCalledWith(expect.objectContaining({ state: 'done' }), expect.anything());
  });

  it('stop() aborts the request in flight and its late answer changes nothing', async () => {
    let answer!: (j: Job) => void;
    const { f, view, signals } = rig({ getJob: () => new Promise<Job>((r) => (answer = r)) });
    f.follow('j1');
    await vi.advanceTimersByTimeAsync(1000);
    f.stop();
    expect(signals[0].aborted).toBe(true);
    answer(job('done'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(view.job).not.toHaveBeenCalled();
  });

  it('after teardown a submit that was still pending cannot start following', async () => {
    const { f, calls } = rig({});
    const t = f.token();
    f.destroy();
    expect(f.current(t)).toBe(false);
    f.follow('j1');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.job).toHaveLength(0);
  });
});

describe('cancel that fails keeps following an active job (review item 5)', () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  it('DELETE fails, the job is still running: polling resumes', async () => {
    const { f, calls, view } = rig({ cancelJob: () => Promise.reject(new ConvertError(500, 'try again')), getJob: async () => job('running', { progress: 0.4 }) });
    await f.cancel('j1');
    expect(view.job).toHaveBeenCalledWith(expect.objectContaining({ state: 'running' }), null);
    const before = calls.job.length;
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls.job.length).toBeGreaterThan(before);
    f.stop();
  });

  it('DELETE fails because it ended: shows how, no polling', async () => {
    const { f, calls, view } = rig({ cancelJob: () => Promise.reject(new ConvertError(409, 'ended')), getJob: async () => job('done') });
    await f.cancel('j1');
    expect(view.job).toHaveBeenCalledWith(expect.objectContaining({ state: 'done' }), null);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.job).toHaveLength(1);
  });

  it('DELETE works: cancelled', async () => {
    const { f, view } = rig({});
    await f.cancel('j1');
    expect(view.cancelled).toHaveBeenCalledOnce();
  });
});

describe('queue-full refreshes the line until there is room (review item 6)', () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  it('re-reads with backoff, stops when one of theirs is gone', async () => {
    const answers = [line(MAX_WAITING), line(MAX_WAITING), line(MAX_WAITING - 1)];
    const { f, calls, view } = rig({ getQueue: async () => answers.shift() ?? line(0) });
    f.watchQueue();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls.queue).toEqual([2000, 6000, 14000]);
    expect(view.queue).toHaveBeenCalledTimes(3);
    expect(hasRoom(line(MAX_WAITING))).toBe(false);
    expect(hasRoom(line(MAX_WAITING - 1))).toBe(true);
  });

  it('counts the caller’s running job too: 9 waiting + 1 running is full, as the engine’s 429 says', async () => {
    expect(hasRoom(running(MAX_WAITING - 1))).toBe(false);
    expect(myJobs(running(MAX_WAITING - 1)).map((r) => r.jobId)).toEqual(['r0', ...mine(MAX_WAITING - 1).map((r) => r.jobId)]);
    // Someone else's running job is not the caller's.
    expect(hasRoom(running(MAX_WAITING - 1, false))).toBe(true);
    expect(hasRoom(running(MAX_WAITING - 2))).toBe(true);

    // Watching keeps going while the running one still counts; it stops once that one ends.
    const answers = [running(MAX_WAITING - 1), running(MAX_WAITING - 1), line(MAX_WAITING - 1)];
    const { f, calls } = rig({ getQueue: async () => answers.shift() ?? line(0) });
    f.watchQueue();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls.queue).toEqual([2000, 6000, 14000]);
  });
});

describe('memory the page lets go of (review item 2)', () => {
  const blobUrl = () => URL.createObjectURL(new Blob(['x']));
  const encodes = (): Encodes => ({ orig: { blob: new Blob(['o']), url: blobUrl(), size: 1 }, out: { webp: { blob: new Blob(['w']), url: blobUrl(), size: 1 }, avif: null } });
  const fakeCanvas = () => ({ width: 4000, height: 3000 }) as unknown as HTMLCanvasElement;
  const alive = (u: string) => resolveObjectURL(u) !== undefined;

  it('a replaced file’s URLs and canvas are freed; samples stay', () => {
    const c = new MediaCache();
    const sample = encodes();
    const first = encodes();
    const pic = fakeCanvas();
    c.putEnc('photo', sample);
    c.putEnc('fAAA', first);
    c.putPicture('fAAA', pic);
    const pair = { a: blobUrl(), b: blobUrl() };
    c.putAv('fAAA:-', pair);
    c.dropWhere((k) => k !== 'photo');
    expect(alive(first.orig.url) || alive(first.out.webp!.url) || alive(pair.a) || alive(pair.b)).toBe(false);
    expect(pic.width * pic.height).toBe(0);
    expect(alive(sample.orig.url)).toBe(true);
    expect(Object.keys(c.enc)).toEqual(['photo']);
  });

  it('teardown frees everything, and a result that lands later is freed on arrival', () => {
    const c = new MediaCache();
    const e = encodes();
    c.putEnc('photo', e);
    c.close();
    expect(alive(e.orig.url)).toBe(false);
    const late = encodes();
    expect(c.putEnc('fBBB', late)).toBe(false);
    expect(alive(late.orig.url) || alive(late.out.webp!.url)).toBe(false);
    const latePic = fakeCanvas();
    c.putPicture('fBBB', latePic);
    expect(latePic.width).toBe(0);
  });

  it('reading a sound file revokes the object URL it made', async () => {
    class FakeMedia {
      preload = '';
      onloadedmetadata: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_: string) {
        queueMicrotask(() => this.onerror?.());
      }
      removeAttribute() {}
      load() {}
    }
    vi.stubGlobal('document', { createElement: () => new FakeMedia() });
    const made: string[] = [];
    const create = URL.createObjectURL.bind(URL);
    const spy = vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      const u = create(b as Blob);
      made.push(u);
      return u;
    });
    try {
      const r = await readFile(new Blob([new Uint8Array(1000)], { type: 'audio/wav' }), 'take.wav', FORMATS.categories, null);
      expect(r.src.kind).toBe('audio');
      expect(made.length).toBeGreaterThan(0);
      expect(made.filter(alive)).toEqual([]);
    } finally {
      spy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe('an image the server converts but this browser cannot draw (review item 4)', () => {
  it('HEIC in Firefox: still convertible, marked as having no preview', async () => {
    const wide: Formats = JSON.parse(JSON.stringify(FORMATS));
    const img = wide.categories.find((c) => c.id === 'image')!;
    img.pairs.push({ from: 'heic', to: 'jpeg', label: 'HEIC → JPEG', ext: 'jpg', mime: 'image/jpeg', accept: ['image/heic'], lossy: true, options: { quality: 85 }, predict: { kind: 'browser-encode' } });
    // No createImageBitmap in Node: the same "cannot decode" a Firefox gives for HEIC.
    const file = new Blob([new Uint8Array(2048)], { type: 'image/heic' });
    const r = await readFile(file, 'IMG_0001.HEIC', wide.categories, null);
    expect(r.src.refuse).toBeUndefined();
    expect(r.src.noPreview).toBe(true);
    expect(r.blob).toBe(file);
    expect(r.picture).toBeNull();
  });

  it('a format the server does not take is still refused by type', async () => {
    const r = await readFile(new Blob([new Uint8Array(64)], { type: 'image/heic' }), 'IMG_0001.HEIC', FORMATS.categories, null);
    expect(r.src.refuse?.kind).toBe('type');
  });
});

describe('a paste’s image is checked before it is downloaded (review item 7)', () => {
  it('over the listed cap: refused, nothing fetched', async () => {
    const f = vi.fn();
    const r = await readPasteImage({ label: 'big.png', size: 60 * MB, url: '/abc/raw' }, FORMATS.categories, null, f as unknown as typeof fetch);
    expect(f).not.toHaveBeenCalled();
    expect(r.src.refuse).toMatchObject({ kind: 'size', bytes: 60 * MB, maxBytes: 50 * MB });
  });

  it('over the pixel cap once the thumbnail told its size: refused, nothing fetched', async () => {
    const f = vi.fn();
    const r = await readPasteImage({ label: 'wide.png', size: MB, url: '/abc/raw', w: 20000, h: 10000 }, FORMATS.categories, null, f as unknown as typeof fetch);
    expect(f).not.toHaveBeenCalled();
    expect(r.src.refuse).toMatchObject({ kind: 'size', pixels: 200_000_000 });
  });

  it('a body longer than listed stops downloading at the cap', async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(MB));
        if (pulled >= 10) c.close();
      },
    });
    const f = (async () => new Response(body)) as unknown as typeof fetch;
    expect(await fetchCapped('/x', 2.5 * MB, f)).toBeNull();
    expect(pulled).toBeLessThanOrEqual(4);
  });

  it('a declared length over the cap is refused without reading the body', async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(1024));
      },
    });
    const f = (async () => new Response(body, { headers: { 'content-length': String(80 * MB) } })) as unknown as typeof fetch;
    expect(await fetchCapped('/x', 50 * MB, f)).toBeNull();
    expect(pulled).toBeLessThanOrEqual(1);
    const ok = (async () => new Response(new Uint8Array(1000), { headers: { 'content-type': 'image/png' } })) as unknown as typeof fetch;
    const b = await fetchCapped('/x', 50 * MB, ok);
    expect(b?.size).toBe(1000);
    expect(b?.type).toBe('image/png');
  });
});

describe('the picker is a native modal that gives focus back (review item 8)', () => {
  class FakeDialog extends EventTarget {
    open = false;
    showModal = vi.fn(() => {
      this.open = true;
    });
    // Native close(): closes and queues a "close" event (Escape does the same).
    close = vi.fn(() => {
      if (!this.open) return;
      this.open = false;
      this.dispatchEvent(new Event('close'));
    });
    getBoundingClientRect() {
      return { left: 100, right: 500, top: 100, bottom: 400 };
    }
  }
  const opener = { isConnected: true, focus: vi.fn() };
  beforeEach(() => {
    opener.focus.mockClear();
    vi.stubGlobal('document', { activeElement: opener, body: {} });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('opens with showModal and, closed by Escape, hands focus back and tells the owner', () => {
    const dlg = new FakeDialog();
    const onclose = vi.fn();
    const a = modalDialog(dlg as unknown as HTMLDialogElement, { open: false, onclose })!;
    a.update!({ open: true, onclose });
    expect(dlg.showModal).toHaveBeenCalledOnce();
    dlg.close(); // Escape
    expect(opener.focus).toHaveBeenCalledOnce();
    expect(onclose).toHaveBeenCalledOnce();
  });

  it('closed from state (Close button, a file picked): closes the dialog and hands focus back', () => {
    const dlg = new FakeDialog();
    const onclose = vi.fn();
    const a = modalDialog(dlg as unknown as HTMLDialogElement, { open: true, onclose })!;
    a.update!({ open: false, onclose });
    expect(dlg.close).toHaveBeenCalled();
    expect(dlg.open).toBe(false);
    expect(opener.focus).toHaveBeenCalledOnce();
    expect(onclose).not.toHaveBeenCalled();
  });

  it('a click on the backdrop closes it; one inside does not', () => {
    const dlg = new FakeDialog();
    const onclose = vi.fn();
    modalDialog(dlg as unknown as HTMLDialogElement, { open: true, onclose });
    const click = (x: number, y: number) => {
      const e = new Event('click') as Event & { clientX: number; clientY: number };
      Object.assign(e, { clientX: x, clientY: y });
      Object.defineProperty(e, 'target', { value: dlg });
      dlg.dispatchEvent(e);
    };
    click(300, 200);
    expect(dlg.open).toBe(true);
    click(20, 20);
    expect(dlg.open).toBe(false);
    expect(onclose).toHaveBeenCalledOnce();
  });
});

describe('imageSize (paste#80)', () => {
  const makeJpeg = (width: number, height: number, orientation?: number): Uint8Array => {
    const parts: Buffer[] = [Buffer.from([0xff, 0xd8])];
    if (orientation !== undefined) {
      const exif = Buffer.from([
        0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x4d, 0x4d, 0x00, 0x2a,
        0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x01, 0x12, 0x00, 0x03,
        0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00,
      ]);
      const app1Len = exif.length + 2;
      parts.push(Buffer.from([0xff, 0xe1, (app1Len >> 8) & 0xff, app1Len & 0xff]), exif);
    }
    parts.push(
      Buffer.from([
        0xff, 0xc0, 0x00, 0x0b, 0x08,
        (height >> 8) & 0xff, height & 0xff,
        (width >> 8) & 0xff, width & 0xff,
        0x01, 0x01, 0x11, 0x00,
      ]),
      Buffer.from([0xff, 0xd9]),
    );
    return new Uint8Array(Buffer.concat(parts));
  };

  it('reads PNG, GIF, WebP, and JPEG headers including EXIF orientation', () => {
    const png1x1 = new Uint8Array(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
        'base64',
      ),
    );
    const gif1x2 = new Uint8Array(
      Buffer.from('47494638396101000200800000ffffff0000002c00000000010002000002024401003b', 'hex'),
    );
    const webpVp8x = new Uint8Array(30);
    webpVp8x.set(Buffer.from('RIFF', 'ascii'), 0);
    webpVp8x.set(Buffer.from('WEBPVP8X', 'ascii'), 8);
    webpVp8x[16] = 10;
    webpVp8x[24] = 99;
    webpVp8x[27] = 49;

    expect(imageSize(png1x1)).toEqual({ w: 1, h: 1 });
    expect(imageSize(gif1x2)).toEqual({ w: 1, h: 2 });
    expect(imageSize(webpVp8x)).toEqual({ w: 100, h: 50 });
    expect(imageSize(makeJpeg(10, 20, 1))).toEqual({ w: 10, h: 20 });
    expect(imageSize(makeJpeg(10, 20, 6))).toEqual({ w: 20, h: 10 });
  });

  it('returns null for WAV and truncated or empty headers', () => {
    const wav = new Uint8Array(
      Buffer.from(
        'RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00' +
          '\x44\xac\x00\x00\x88\x58\x01\x00\x02\x00\x10\x00data\x00\x00\x00\x00',
        'latin1',
      ),
    );
    const png1x1 = new Uint8Array(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
        'base64',
      ),
    );
    expect(imageSize(wav)).toBeNull();
    expect(imageSize(png1x1.subarray(0, 8))).toBeNull();
    expect(imageSize(png1x1.subarray(0, 20))).toBeNull();
    expect(imageSize(makeJpeg(10, 20).subarray(0, 4))).toBeNull();
    expect(imageSize(new Uint8Array(0))).toBeNull();
  });
});
