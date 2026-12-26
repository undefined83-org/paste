<script lang="ts">
  // The convert pages (paste#42, design B "Result bench"): the hub, a category page and a pair
  // page. Every target is a predicted outcome: its size against the original, what it keeps
  // and loses, the time it takes. Images are really encoded here (canvas toBlob); sound shows
  // a spectrogram cut at the target's low-pass, video a frame. Choosing a result and pressing
  // Convert uploads the file (or names the paste's file), queues the job and turns the chosen
  // row into its progress bar; when done the measured size sits beside the prediction.
  import { onMount, untrack } from 'svelte';
  import Base from '#lib/components/Base.svelte';
  import type { BaseData } from '../../../routes/+layout.server';
  import Icon from './Icon.svelte';
  import Split from './Split.svelte';
  import './convert.css';
  import {
    ConvertError,
    cancelJob,
    createPaste,
    getJob,
    getQueue,
    startConvert,
    type Caps,
    type Category,
    type Formats,
    type Job,
    type Queue,
    type QueueRow,
  } from '#lib/client/convert-api.ts';
  import {
    CAT_H1,
    CAT_TITLE,
    MAX_WAITING,
    SRC_LABEL,
    allPairs,
    article,
    category,
    categoryLead,
    codecName,
    fmtCapBytes,
    fmtDur,
    fmtSize,
    fmtWait,
    gifMaxSeconds,
    gifMaxWidth,
    limitBoxes,
    limitsLine,
    norm,
    ordinal,
    targetLabel,
    type PairInfo,
    type PickFile,
    type PickPaste,
    forUpload,
  } from '#lib/convert/catalog.ts';
  import {
    CAT_SAMPLES,
    SAMPLES,
    delta,
    keptKhz,
    outName,
    predict,
    sample,
    sampleFor,
    sourceCeil,
    sourceLine,
    targetsFor,
    timeText,
    type Fact,
    type Prediction,
    type Sample,
    type Source,
    type Target,
  } from '#lib/convert/bench.ts';
  import * as media from '#lib/client/convert-media.ts';
  import type { Encodes, Read } from '#lib/client/convert-media.ts';
  import { MediaCache, releaseCanvas, releaseEncodes, revoke } from '#lib/client/convert-cache.ts';
  import { Follower, myJobs } from '#lib/client/convert-follow.ts';
  import { modalDialog } from '#lib/client/modal-dialog.ts';

  export type Route = { screen: 'hub' } | { screen: 'category'; cat: Category } | { screen: 'pair'; slug: string };

  interface Props {
    base: BaseData;
    formats: Formats | null;
    queue: Queue | null;
    pastes: PickPaste[];
    route: Route;
  }
  // Destructured: a whole-props object would pull rest_props into the runtime chunk every page loads.
  let { base, formats, pastes, route, queue: firstQueue }: Props = $props();

  type Phase = 'empty' | 'picked' | 'refused-type' | 'refused-size' | 'sending' | 'queued' | 'converting' | 'cancelled' | 'failed' | 'queue-full' | 'done';
  type Origin = 'upload' | 'paste';
  interface FromPaste {
    id: string;
    name: string;
    label: string;
    visibility: string;
    dl: string;
  }

  const MB = 1024 * 1024;

  // ── state ──
  function init() {
    const r = route;
    return {
      screen: (r.screen === 'pair' ? 'bench' : r.screen) as 'hub' | 'category' | 'bench',
      cat: (r.screen === 'category' ? r.cat : 'image') as Category,
      slug: r.screen === 'pair' ? r.slug : null,
      queue: firstQueue,
    };
  }
  const first = init();
  let screen = $state(first.screen);
  let cat = $state(first.cat);
  const pairSlug = first.slug;
  let catIdx = $state(0);
  let src = $state<Source | null>(null);
  let blob = $state.raw<Blob | null>(null);
  let origin = $state<Origin>('upload');
  let fromPaste = $state<FromPaste | null>(null);
  let target = $state<string | null>(null);
  let vis = $state('unlisted');
  let phase = $state<Phase>('empty');
  let job = $state<Job | null>(null);
  let pasteId = $state<string | null>(null);
  let queue = $state<Queue | null>(first.queue);
  let errMsg = $state<string | null>(null);
  let split = $state(50);
  let zoom = $state(false);
  let picker = $state(false);
  let reading = $state(false);
  let enc = $state.raw<Record<string, Encodes>>({});
  let av = $state.raw<Record<string, { a: string; b: string }>>({});
  let pictures = $state.raw<Record<string, HTMLCanvasElement>>({});
  // Owns the object URLs and canvases above: a replaced file's are freed, and all on teardown.
  const cache = new MediaCache(() => {
    enc = cache.enc;
    av = cache.av;
    pictures = cache.pictures;
  });
  const isSample = (k: string) => k in SAMPLES;
  /** A result for a file the page has since let go of (or a page that is gone). */
  const stale = (k: string) => cache.isClosed || (!isSample(k) && src?.key !== k);
  const pending = new Set<string>();
  let fileInput = $state<HTMLInputElement | null>(null);
  let dragOver = $state(false);

  const pairs = $derived(formats ? allPairs(formats) : []);
  const cats = $derived(formats?.categories ?? []);
  const capsBy = $derived(Object.fromEntries(cats.map((c) => [c.id, c.caps])) as Partial<Record<Category, Caps>>);
  const pagePair = $derived(pairSlug ? (pairs.find((p) => p.slug === pairSlug) ?? null) : null);
  const catSrc = $derived(sample(CAT_SAMPLES[cat][catIdx][0]));
  const cur = $derived(screen === 'category' ? catSrc : src);
  const curTargets = $derived(cur && !cur.refuse ? targetsFor(cur, pairs, capsBy) : []);
  const tgt = $derived(cur ? chosen(cur, curTargets) : null);
  const busy = $derived(phase === 'sending' || phase === 'queued' || phase === 'converting');
  const jobPid = $derived(origin === 'paste' ? (fromPaste?.id ?? null) : pasteId);

  // ── predictions ──
  const encKey = (s: Source) => (s.key === 'reaction' ? 'spinner' : s.key);
  function origSize(s: Source): number | null {
    if (s.kind === 'image' && enc[s.key]) return enc[s.key].orig.size;
    return s.size || null;
  }
  function predOf(s: Source, t: Target): Prediction {
    const e = enc[encKey(s)];
    return predict(s, t, t.pair.cat === 'image' ? (e?.out[t.pair.to]?.size ?? null) : undefined);
  }
  function chosen(s: Source, ts: Target[]): Target | null {
    const on = ts.filter((t) => !t.off);
    const pick = on.find((t) => t.pair.to === target);
    if (pick) return pick;
    if (screen === 'bench' && pagePair) {
      const pp = on.find((t) => t.pair.to === pagePair.to);
      if (pp) return pp;
    }
    if (screen === 'bench' && !pagePair && s.kind === 'image') {
      let best: Target | null = null;
      let bs = Infinity;
      for (const t of on) {
        const z = predOf(s, t).size;
        if (z != null && z < bs) {
          bs = z;
          best = t;
        }
      }
      if (best) return best;
    }
    return on[0] ?? null;
  }

  // ── encodes and previews, in the browser only ──
  function ensureEnc(key: string) {
    if (enc[key] || pending.has('e:' + key)) return;
    const s = SAMPLES[key];
    if (!s || s.kind !== 'image') return;
    pending.add('e:' + key);
    media.encodeSample(s, pairs).then(
      (r) => {
        releaseCanvas(r.picture);
        cache.putEnc(key, r.enc);
      },
      () => pending.delete('e:' + key),
    );
  }
  const avKey = (s: Source, t: Target | null) => `${s.key}:${t?.pair.to ?? '-'}`;
  function ensureAv(s: Source, t: Target | null) {
    const k = avKey(s, t);
    if (av[k] || pending.has('a:' + k)) return;
    pending.add('a:' + k);
    const m = media;
    (async () => {
      try {
        let r: { a: string; b: string } | null = null;
        if ((t && t.pair.cat === 'audio') || s.kind === 'audio') {
          const ceil = sourceCeil(s);
          r = await m.spectroPair(ceil, t ? keptKhz(s, t.pair) : ceil, !!t?.pair.lossy, s.key === 'song');
        } else {
          const own = pictures[s.key];
          const pic = own ?? (s.sample ? m.sampleCanvas(s as Sample) : null);
          if (pic) {
            const a = await m.canvasUrl(pic);
            let b = a;
            if (t && t.pair.to === 'gif') {
              const sw = s.w ?? pic.width;
              b = await m.canvasUrl(m.quantGif(pic, Math.round((Math.min(gifMaxWidth(t.pair), sw) * pic.width) / sw)));
            }
            r = { a, b };
            if (!own) releaseCanvas(pic);
          }
        }
        if (r && stale(s.key)) {
          revoke(r.a, r.b);
          pending.delete('a:' + k);
        } else if (r) cache.putAv(k, r);
        else pending.delete('a:' + k);
      } catch {
        pending.delete('a:' + k);
      }
    })();
  }

  $effect(() => {
    const need: string[] = [];
    if (screen === 'hub' || (screen === 'category' && cat === 'image')) need.push('photo', 'photojpg', 'photowebp', 'spinner');
    const s = cur;
    const t = tgt;
    if (s?.sample) need.push(encKey(s));
    untrack(() => {
      for (const k of need) ensureEnc(k);
      if (s && !s.refuse) {
        if (s.kind !== 'image') ensureAv(s, t && t.pair.cat === 'image' ? null : t);
        if (s.kind === 'video') ensureAv(s, null);
      }
    });
  });

  // ── the server's line ──
  const rowId = (r: QueueRow) => r.jobId;
  const rowName = (r: QueueRow) => `${r.fileName ?? 'private paste'} → ${targetLabel(r.to)}`;
  const isMe = (r: QueueRow) => !!job && r.mine && rowId(r) === job.id;
  interface LaneRow {
    run: boolean;
    n: string;
    name: string;
    who: string;
    right: string;
    me?: boolean;
  }
  const ahead = $derived.by(() => {
    const out: QueueRow[] = [];
    const q = queue;
    if (!q || job?.state === 'running') return out;
    if (q.running && !isMe(q.running)) out.push(q.running);
    const mine = job?.position ?? Infinity;
    const waits = q.waiting.filter((r) => !isMe(r) && (job ? (r.position ?? Infinity) < mine : true));
    return out.concat(waits.sort((a, b) => (a.position ?? 0) - (b.position ?? 0)));
  });
  const aheadCount = $derived(queue ? ahead.length : Math.max(1, job?.position ?? 1));
  const waitSec = $derived(ahead.reduce((a, r) => a + (r.etaSec ?? 0), 0));
  const laneRows = $derived.by((): LaneRow[] => {
    const rows: LaneRow[] = ahead.map((r, i) => ({
      run: r === queue?.running,
      n: r === queue?.running ? '▶' : String(i + 1),
      name: rowName(r),
      who: r.mine ? 'you' : (r.owner ?? ''),
      right: r === queue?.running ? `${Math.round((r.progress ?? 0) * 100)}%` : r.etaSec ? `~${fmtWait(r.etaSec)}` : '',
    }));
    if (src && tgt)
      rows.push({
        run: phase === 'converting',
        n: phase === 'converting' ? '▶' : String(rows.length + 1),
        name: `${src.name} → ${tgt.pair.target}`,
        who: 'you',
        right: phase === 'converting' ? `${progress}%` : '',
        me: true,
      });
    return rows;
  });
  // The engine's 429 counts the caller's running job as well as the waiting ones.
  const mine = $derived(myJobs(queue));
  const progress = $derived(Math.round((job?.progress ?? 0) * 100));
  const placeText = $derived(aheadCount <= 1 ? 'next' : `${ordinal(aheadCount + 1)} in line`);

  // ── actions ──
  function applyJob(j: Job) {
    job = j;
    if (j.state === 'queued') phase = 'queued';
    else if (j.state === 'running') phase = 'converting';
    else if (j.state === 'done') phase = 'done';
    else if (j.state === 'cancelled') phase = 'cancelled';
    else {
      phase = 'failed';
      errMsg = j.error ?? 'the server could not convert it';
    }
  }
  const follower = new Follower(
    { getJob: (id, sig) => getJob(id, fetch, sig), getQueue: (sig) => getQueue(fetch, sig), cancelJob: (id) => cancelJob(id) },
    {
      job(j, q) {
        if (q) queue = q;
        applyJob(j);
      },
      queue(q) {
        queue = q;
      },
      gone() {
        phase = 'failed';
        errMsg = 'the job is gone from the server';
      },
      signedOut() {
        phase = 'failed';
        errMsg = 'you are signed out; sign in again to see how it went (the conversion is not affected)';
      },
      cancelled() {
        phase = 'cancelled';
      },
      cancelFailed(msg) {
        phase = 'failed';
        errMsg = msg;
      },
    },
  );
  onMount(() => () => {
    follower.destroy();
    cache.close();
  });

  function reset(s: Source | null, o: Origin, from: FromPaste | null) {
    follower.stop();
    // The file this replaces: its encodes, URLs and canvas go now, not when the page does.
    cache.dropWhere((k) => !isSample(k) && k !== s?.key);
    src = s;
    origin = o;
    fromPaste = from;
    target = null;
    job = null;
    pasteId = null;
    errMsg = null;
    zoom = false;
    split = 50;
    screen = 'bench';
    phase = !s ? 'empty' : s.refuse ? (s.refuse.kind === 'type' ? 'refused-type' : 'refused-size') : 'picked';
  }

  function useSample(key: string) {
    blob = null;
    reset(sample(key), 'upload', null);
  }

  async function applyRead(r: Read, o: Origin, from: FromPaste | null) {
    blob = r.blob;
    reset(r.src, o, from);
    const s = r.src;
    if (s.refuse) return;
    let pic = r.picture;
    if (s.kind === 'video' && !pic && s.fmt !== 'agif') pic = media.placeholderFrame(s.w ?? 16, s.h ?? 9, s.codec ?? 'Video');
    if (pic && stale(s.key)) return releaseCanvas(pic);
    if (pic) cache.putPicture(s.key, pic);
    if (r.blob && r.picture && (s.kind === 'image' || s.fmt === 'agif')) {
      const e = await media.encodeFile(r.blob, r.picture, !!s.alpha, s.kind === 'image' ? s.fmt : 'gif', pairs);
      if (stale(s.key)) releaseEncodes(e);
      else cache.putEnc(s.key, e);
    }
  }

  async function takeFile(f: File | undefined) {
    if (!f || !formats) return;
    reading = true;
    try {
      const r = await media.readFile(f, f.name, forUpload(formats).categories, pagePair && pagePair.cat === 'video' && pagePair.from === 'gif' ? 'video' : (pagePair?.cat ?? null));
      if (follower.destroyed) return releaseCanvas(r.picture ?? undefined);
      await applyRead(r, 'upload', null);
    } finally {
      reading = false;
    }
  }

  function pickFile() {
    fileInput?.click();
  }

  function change() {
    if (origin === 'paste') picker = true;
    else reset(null, 'upload', null);
  }

  function pickTarget(to: string) {
    if (busy && screen === 'bench') return;
    if (screen === 'bench' && (phase === 'done' || phase === 'cancelled' || phase === 'failed' || phase === 'queue-full')) {
      if (phase === 'done' && to === tgt?.pair.to) return;
      follower.stop();
      phase = 'picked';
      job = null;
      errMsg = null;
    }
    target = to;
  }

  async function convert() {
    const s = src;
    const t = tgt;
    if (!s || !t || busy) return;
    if (s.sample && s.kind !== 'image') return pickFile();
    target = t.pair.to;
    phase = 'sending';
    errMsg = null;
    follower.stop();
    // Stale once the page resets or goes away: a late answer then changes nothing.
    const tok = follower.token();
    try {
      let pid = jobPid;
      if (!pid) {
        const bytes = blob ?? enc[s.key]?.orig.blob;
        if (!bytes) throw new ConvertError(0, 'the file is not ready yet');
        pid = (await createPaste(bytes, s.name, vis)).id;
        if (!follower.current(tok)) return;
        pasteId = pid;
      }
      const j = await startConvert(pid, origin === 'paste' ? (fromPaste?.name ?? '') : '', t.pair.wireTo);
      if (!follower.current(tok)) return;
      const q = await getQueue().catch(() => queue);
      if (!follower.current(tok)) return;
      queue = q;
      applyJob(j);
      if (j.state === 'queued' || j.state === 'running') follower.follow(j.id);
      else follower.refreshQueue();
    } catch (e) {
      if (!follower.current(tok)) return;
      const st = e instanceof ConvertError ? e.status : 0;
      const msg = e instanceof Error ? e.message : String(e);
      if (st === 413) {
        src = { ...s, refuse: { kind: 'size', bytes: s.size, maxBytes: category(formats!, t.pair.cat)?.caps.maxBytes ?? 0, cat: t.pair.cat, message: msg } };
        phase = 'refused-size';
      } else if (st === 415) {
        src = { ...s, refuse: { kind: 'type', label: SRC_LABEL[s.fmt] ?? s.fmt.toUpperCase(), accepted: acceptedList(t.pair.cat), message: msg } };
        phase = 'refused-type';
      } else if (st === 429) {
        const q = await getQueue().catch(() => queue);
        if (!follower.current(tok)) return;
        queue = q;
        phase = 'queue-full';
        // Re-read the line, slower each time, until one of theirs ends and "Convert now" is back.
        follower.watchQueue();
      } else {
        phase = 'failed';
        errMsg = msg;
      }
    }
  }

  function cancel() {
    // A failed DELETE (409: it ended first) shows the job's real state, and keeps following it
    // when that is still queued or running.
    if (job) return follower.cancel(job.id);
  }

  async function unqueue(r: QueueRow) {
    const id = rowId(r);
    if (!id) return;
    try {
      await cancelJob(id);
    } catch {
      /* it ended meanwhile */
    }
    if (follower.destroyed) return;
    const q = await getQueue().catch(() => queue);
    if (follower.destroyed) return;
    queue = q;
    if (phase === 'queue-full') follower.watchQueue();
  }

  // ── the "From a paste" sheet ──
  const VIS: Record<string, [string, 'link' | 'lock' | 'globe']> = { unlisted: ['Unlisted', 'link'], private: ['Private', 'lock'], public: ['Public', 'globe'] };
  const ext = (n: string) => (/\.([^.]+)$/.exec(n)?.[1] ?? '').toLowerCase();
  function fileKind(f: PickFile): Category | 'doc' {
    const e = ext(f.label);
    const t = f.contentType;
    if (t.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'heic', 'avif'].includes(e)) return 'image';
    if (t.startsWith('audio/') || ['wav', 'flac', 'mp3', 'm4a', 'opus', 'ogg', 'aac'].includes(e)) return 'audio';
    if (t.startsWith('video/') || ['mp4', 'mov', 'm4v', 'webm', 'mkv'].includes(e)) return 'video';
    return 'doc';
  }
  function imgFmt(f: PickFile): string {
    const e = ext(f.label);
    return norm(e || f.contentType.split('/')[1] || '');
  }
  // A thumbnail is the file itself (there is no smaller rendition), so only images within the
  // conversion cap get one: opening the sheet must not download a 60 MiB PNG. Larger ones get the icon.
  const thumbCap = $derived(formats ? (category(formats, 'image')?.caps.maxBytes ?? 0) : 0);
  // Pixel sizes of the picker's image thumbnails, read as they load (the server only probes video).
  let thumbDims = $state.raw<Record<string, string>>({});
  // On the thumbnail's box, not the <img>: an action on an <img> costs every page a runtime helper.
  function thumbOf(box: HTMLElement, f: PickFile) {
    const img = box.querySelector('img');
    if (!img) return;
    const read = () => {
      if (img.naturalWidth && !thumbDims[f.url]) thumbDims = { ...thumbDims, [f.url]: `${img.naturalWidth}×${img.naturalHeight}` };
    };
    if (img.complete) read();
    img.addEventListener('load', read);
    return { destroy: () => img.removeEventListener('load', read) };
  }
  function fileDesc(f: PickFile): string {
    const k = fileKind(f);
    if (k === 'doc') return `document · ${fmtSize(f.size)}`;
    if (k === 'image') return `image · ${SRC_LABEL[imgFmt(f)] ?? imgFmt(f).toUpperCase()} · ${thumbDims[f.url] ?? fmtSize(f.size)}`;
    if (k === 'video' && f.media?.codec) {
      const c = codecName(f.media.codec);
      const deep = f.media.bitDepth && f.media.bitDepth > 8 ? ` ${f.media.bitDepth}-bit` : '';
      return `video · ${c}${deep}${f.media.w && f.media.h ? ` ${f.media.w}×${f.media.h}` : ''} · ${fmtSize(f.size)}`;
    }
    return `${k} · ${fmtSize(f.size)}`;
  }
  function fits(f: PickFile): string | null {
    const k = fileKind(f);
    if (k === 'doc') return 'Documents can’t be converted';
    const pr = pagePair;
    if (!pr) return null;
    if (pr.cat === 'image') {
      if (k !== 'image') return 'Not an image';
      const fm = imgFmt(f);
      return fm === pr.from ? null : `A ${SRC_LABEL[fm] ?? fm.toUpperCase()}; this page takes ${SRC_LABEL[pr.from] ?? pr.from}`;
    }
    if (pr.cat === 'audio') return k === 'audio' || (k === 'video' && f.media?.audio !== null) ? null : 'No sound track';
    if (pr.from === 'gif') return k === 'image' && imgFmt(f) === 'gif' ? null : 'Not a GIF';
    return k === 'video' ? null : 'Not a video';
  }
  /** The caps the browser can check before submitting; the server checks pixels and length only
   *  after its worker probes the file (paste#37), so a refusal shown here saves a failed job. */
  function capped(s: Source, c: Category): Source {
    const k = category(formats!, c)?.caps;
    if (!k) return s;
    const overSec = k.maxSeconds && s.dur != null && s.dur > k.maxSeconds;
    if (s.size <= k.maxBytes && !overSec) return s;
    return { ...s, refuse: { kind: 'size', bytes: s.size, maxBytes: k.maxBytes, seconds: overSec ? s.dur : undefined, maxSeconds: k.maxSeconds, cat: c } };
  }

  async function useFile(p: PickPaste, f: PickFile) {
    picker = false;
    const from: FromPaste = { id: p.id, name: f.name, label: f.label, visibility: p.visibility, dl: f.dl };
    const k = fileKind(f);
    reading = true;
    try {
      const m = media;
      if (k === 'image') {
        // Its listed size (and pixels, once the thumbnail loaded) are checked before any byte is
        // fetched, and the fetch stops at the cap.
        const [w, h] = (thumbDims[f.url] ?? '').split('×').map(Number);
        const r = await m.readPasteImage({ label: f.label, size: f.size, url: f.url, w: w || undefined, h: h || undefined }, cats, pagePair?.cat === 'video' ? 'video' : null);
        if (follower.destroyed) return releaseCanvas(r.picture ?? undefined);
        await applyRead(r, 'paste', from);
        return;
      }
      const key = 'p' + Math.random().toString(36).slice(2, 9);
      if (k === 'audio') {
        const fmt = ({ aac: 'm4a', ogg: 'opus', jpg: 'jpeg' } as Record<string, string>)[ext(f.label)] ?? ext(f.label);
        const known = await m.mediaDuration(f.url, 'audio');
        const dur = known ?? f.size / 16000;
        const lossless = fmt === 'wav' || fmt === 'flac';
        const label = SRC_LABEL[fmt] ?? fmt.toUpperCase();
        const as: Source = { key, name: f.label, kind: 'audio', fmt, size: f.size, dur, lossless, ceil: lossless ? 22.05 : 16, codec: lossless ? `${label}, lossless` : label };
        await applyRead({ src: capped(known != null ? as : { ...as, dur: undefined }, 'audio'), picture: null, blob: null }, 'paste', from);
        if (known == null && src?.key === key) src = { ...src, dur };
        return;
      }
      const md = f.media;
      const plain = md?.codec === 'h264' && (md.bitDepth ?? 8) <= 8;
      const c = md?.codec ? codecName(md.codec) : 'Video';
      const deep = md?.bitDepth && md.bitDepth > 8 ? ` ${md.bitDepth}-bit` : '';
      const dur = md?.dur ?? (await m.mediaDuration(f.url, 'video')) ?? undefined;
      const s: Source = {
        key,
        name: f.label,
        kind: 'video',
        fmt: plain ? (ext(f.label) === 'mov' ? 'mov' : 'mp4') : 'hevc',
        size: f.size,
        dur,
        w: md?.w,
        h: md?.h,
        codec: `${c}${deep}${md?.w ? ` ${md.w}×${md.h}` : ''}`,
        audio: md ? (md.audio ? { codec: md.audio.toUpperCase() === 'AAC' ? 'AAC' : md.audio, ceil: 16 } : null) : undefined,
        plain,
      };
      const cs = capped(s, 'video');
      const pic = cs.refuse ? null : await m.videoFrame(f.url);
      await applyRead({ src: cs, picture: pic, blob: null }, 'paste', from);
    } finally {
      reading = false;
    }
  }

  // ── wording ──
  const CAT_WORD: Record<Category, string> = { image: 'Images', audio: 'Sound files', video: 'Videos' };
  function acceptedList(c: Category, joiner = 'and'): string {
    const xs = [...new Set((category(formats!, c)?.pairs ?? []).map((p) => norm(p.from)))]
      .filter((x) => x !== 'audio' && x !== 'video')
      .map((x) => SRC_LABEL[x] ?? x.toUpperCase());
    if (!xs.length) return c === 'audio' ? 'any sound the server’s ffmpeg reads' : 'MP4';
    return xs.length < 2 ? xs[0] : `${xs.slice(0, -1).join(', ')} ${joiner} ${xs[xs.length - 1]}`;
  }
  const fmtLabel = (s: Source) => (s.fmt === 'agif' ? 'GIF' : (SRC_LABEL[s.fmt] ?? s.fmt.toUpperCase()));
  const mp = (s: Source) => ((s.w ?? 0) * (s.h ?? 0)) / 1e6;
  function srcMeta(s: Source): string {
    if (s.kind === 'image') {
      const z = s.refuse ? s.size : (origSize(s) ?? s.size);
      const dims = s.w && s.h ? ` · ${s.w}×${s.h} · ${mp(s).toFixed(mp(s) >= 100 ? 0 : 1)} MP` : '';
      return `${fmtLabel(s)} · ${fmtSize(z)}${dims}`;
    }
    const sound = s.kind === 'video' ? ` · sound: ${s.audio ? s.audio.codec : s.audio === null ? 'none' : 'read on upload'}` : '';
    return `${s.codec ?? fmtLabel(s)}${s.dur != null ? ` · ${fmtDur(s.dur)}` : ''} · ${fmtSize(s.size)}${sound}`;
  }
  const srcLabel = $derived.by(() => {
    const p = pagePair;
    if (!p) return 'file';
    if (p.to === 'h264') return 'MP4 that may not play everywhere';
    const l = SRC_LABEL[p.from] ?? p.from.toUpperCase();
    return p.cat === 'audio' && (p.from === 'mp4' || p.from === 'mov') ? `${l} (video or audio)` : l;
  });
  const benchTitle = $derived(pagePair ? pagePair.title : src ? `Convert ${src.name}` : 'Convert a file');

  // ── bench model ──
  interface OnRow {
    off: false;
    to: string;
    label: string;
    sel: boolean;
    size: string;
    d: { cls: string; text: string };
    badges: [string, string][];
    fill: string | null;
    ghost: string | null;
    prog: string | null;
    mark: string;
    extra: { cls: string; text: string } | null;
    facts: Fact[];
    time: string;
    disabled: boolean;
  }
  type Row = OnRow | { off: true; label: string; why: string };
  function benchModel(s: Source, ctx: 'category' | 'bench') {
    const ts = targetsFor(s, pairs, capsBy);
    const preds = ts.map((t) => (t.off ? null : predOf(s, t)));
    const orig = origSize(s) ?? 0;
    // The measured size of a finished job is on the same scale as the predictions.
    const doneSize = ctx === 'bench' && phase === 'done' && job?.output ? job.output.size : 0;
    const max = Math.max(orig, doneSize, ...preds.map((p) => p?.size ?? 0)) || 1;
    const w = (v: number) => Math.max(1.5, (v / max) * 100).toFixed(1);
    const ok = preds.map((p, i) => (p && p.size != null ? i : -1)).filter((i) => i >= 0);
    const minI = ok.length > 1 ? ok.reduce((a, i) => (preds[i]!.size! < preds[a]!.size! ? i : a), ok[0]) : -1;
    const sel = chosen(s, ts);
    const jobOn = ctx === 'bench' && ['sending', 'queued', 'converting', 'done', 'cancelled', 'failed'].includes(phase);
    const rows: Row[] = [];
    const seen = new Set<string>();
    ts.forEach((t, i) => {
      if (t.off) {
        if (seen.has(t.off)) return;
        seen.add(t.off);
        rows.push({ off: true, label: ts.filter((y) => y.off === t.off).map((y) => y.pair.target).join(', '), why: t.off });
        return;
      }
      const p = preds[i]!;
      const isSel = sel === t;
      const measured = isSel && ctx === 'bench' && phase === 'done' && job?.output ? job.output.size : null;
      const size = measured ?? p.size;
      const badges: [string, string][] = [];
      if (i === minI) badges.push(['ok', 'Smallest']);
      if (ctx === 'bench' && pagePair && pagePair.to === t.pair.to && pagePair.cat === t.pair.cat) badges.push(['acc', 'This page']);
      let fill: string | null = size != null ? w(size) : '0';
      let ghost: string | null = null;
      let prog: string | null = null;
      let extra: OnRow['extra'] = null;
      if (isSel && jobOn) {
        if (phase === 'sending') extra = { cls: 'acc', text: 'Uploading…' };
        if (phase === 'queued') {
          fill = null;
          ghost = w(p.size ?? 0);
          extra = { cls: 'acc', text: `Waiting · ${placeText}` };
        }
        if (phase === 'converting') {
          fill = null;
          ghost = w(p.size ?? 0);
          prog = ((+w(p.size ?? 0) * progress) / 100).toFixed(1);
          extra = { cls: 'acc b', text: `Converting · ${progress}%` };
        }
        if (phase === 'done') {
          extra = { cls: 'okt', text: `✓ Measured; predicted ~${fmtSize(p.size)}` };
          badges.push(['ok', 'Done']);
        }
        if (phase === 'cancelled') extra = { cls: 'cv-subtle', text: 'Cancelled, nothing written' };
        if (phase === 'failed') extra = { cls: 'x', text: 'Failed, nothing written' };
      }
      // Encoded here, but this browser cannot write the format (AVIF in most): no size to show.
      // Or this browser cannot decode the source at all (HEIC outside Safari): nothing to encode.
      const cantWrite = size == null && t.pair.cat === 'image' && !!enc[encKey(s)] && enc[encKey(s)].out[t.pair.to] == null;
      const unknown = cantWrite || (size == null && t.pair.cat === 'image' && !!s.noPreview);
      rows.push({
        off: false,
        to: t.pair.to,
        label: t.pair.target,
        sel: isSel,
        size: size == null ? (unknown ? '?' : '…') : (measured != null ? '' : '~') + fmtSize(size),
        d: delta(size, orig),
        badges,
        fill,
        ghost,
        prog,
        mark: w(orig),
        extra,
        facts: cantWrite ? [['w', `This browser can’t write ${t.pair.target}, so no size or preview here`] as Fact, ...p.facts] : p.facts,
        time: timeText(p.time),
        disabled: jobOn && (phase === 'sending' || phase === 'queued' || phase === 'converting'),
      });
    });
    const facts = [sourceLine(s)];
    if (s.dur) facts.push(fmtDur(s.dur));
    facts.push('Stays as it is');
    return { fmt: fmtLabel(s), orig: fmtSize(orig || null), origW: w(orig), facts, rows };
  }

  // ── preview model ──
  function previewModel(s: Source, t: Target | null, ctx: 'category' | 'bench') {
    const tk = t?.pair.cat ?? null;
    const done = ctx === 'bench' && phase === 'done' && !!job?.output;
    const p = t ? predOf(s, t) : null;
    if (s.kind === 'image' && (!tk || tk === 'image')) {
      const e = enc[s.key];
      const b = e ? (t ? (done ? job!.output!.url : (e.out[t.pair.to]?.url ?? e.orig.url)) : e.orig.url) : null;
      const ar = s.w && s.h ? (s.w / s.h < 1.2 ? '4/3' : `${s.w}/${s.h}`) : '3/2';
      return {
        a: e?.orig.url ?? null,
        b,
        ar,
        left: { name: 'Original', text: `${fmtLabel(s)} · ${fmtSize(origSize(s))}` },
        right: t ? { name: t.pair.target, text: done ? fmtSize(job!.output!.size) : `~${fmtSize(p?.size)}` } : null,
        foot: s.noPreview
          ? 'The server converts it all the same; sizes are known once it has.'
          : done
            ? 'Measured: the server’s file, decoded here.'
            : 'Right side: this picture really encoded at the target’s settings, here in your browser.',
        zoomable: !s.noPreview,
        note: s.noPreview ? `Preview unavailable in this browser: it can’t show ${fmtLabel(s)} pictures.` : null,
      };
    }
    const sound = tk === 'audio' || (s.kind === 'audio' && !tk) || s.kind === 'audio';
    const r = av[avKey(s, tk === 'image' ? null : t)] ?? null;
    if (sound) {
      const ceil = sourceCeil(s);
      return {
        a: r?.a ?? null,
        b: r?.b ?? null,
        ar: '800/260',
        left: { name: 'Original', text: `sound up to ${+ceil.toFixed(2)} kHz` },
        right: t ? { name: t.pair.target, text: `up to ${+keptKhz(s, t.pair).toFixed(2)} kHz` } : null,
        foot: 'What each format keeps of the sound, from the server’s encoder settings. Dark band = removed.',
        zoomable: false,
        note: null,
      };
    }
    const gif = t?.pair.to === 'gif';
    return {
      a: r?.a ?? null,
      b: r?.b ?? null,
      ar: s.w && s.h ? `${s.w}/${s.h}` : '16/9',
      left: { name: 'Original', text: (s.codec ?? fmtLabel(s)).split(',')[0] },
      right: t ? { name: t.pair.target, text: gif ? `${gifMaxWidth(t.pair)} px, 256 colours` : 'same picture' } : null,
      foot: gif ? 'Right side: this frame scaled and reduced to GIF colours, as the server will.' : 'The picture stays the same; what changes is where it plays.',
      zoomable: false,
      note: null,
    };
  }

  // ── hub ──
  function miniRows(key: string, pickTs?: (ts: Target[]) => Target[], name?: (t: Target) => string) {
    const s = sample(key);
    const e = enc[encKey(s)];
    const ts = targetsFor(s, pairs, capsBy).filter((t) => !t.off && !(t.pair.cat === 'image' && e && e.out[t.pair.to] == null));
    const chosenTs = pickTs ? pickTs(ts) : ts;
    const rows: { l: string; v: number | null; cls: string }[] = [{ l: fmtLabel(s).replace(' MP4', ''), v: origSize(s), cls: 'src' }];
    for (const t of chosenTs) rows.push({ l: name ? name(t) : t.pair.target.replace(' MP4', ''), v: predOf(s, t).size, cls: '' });
    const vs = rows.slice(1).map((r) => r.v ?? Infinity);
    const m = Math.min(...vs);
    if (Number.isFinite(m)) rows.find((r, i) => i > 0 && r.v === m)!.cls = 'best';
    const max = Math.max(...rows.map((r) => r.v ?? 0)) || 1;
    return rows.map((r) => ({ ...r, w: r.v ? Math.max(2, (r.v / max) * 100) : 0 }));
  }
  const uniq = <T,>(xs: T[]) => [...new Set(xs)];
  const listOr = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`);
  const hubCats = $derived.by(() => {
    const out: { cat: Category; sub: string; rows: ReturnType<typeof miniRows>; cap: string }[] = [];
    for (const c of cats) {
      if (!c.pairs.length) continue;
      const ps = pairs.filter((p) => p.cat === c.id);
      if (c.id === 'image') {
        out.push({
          cat: 'image',
          sub: `${uniq(ps.map((p) => p.from)).length} formats in, ${listOr(uniq(ps.map((p) => p.target)))} out.`,
          rows: miniRows('photo'),
          cap: `This ${SAMPLES.photo.w}×${SAMPLES.photo.h} photo, encoded in your browser.`,
        });
      } else if (c.id === 'audio') {
        const rows = miniRows('podcast');
        const [head, ...rest] = rows;
        out.push({
          cat: 'audio',
          sub: `Any sound ffmpeg reads, ${uniq(ps.map((p) => p.to)).length} formats out.`,
          rows: [head, ...rest.sort((a, b) => (b.v ?? 0) - (a.v ?? 0))],
          cap: `A ${Math.round(SAMPLES.podcast.dur! / 60)}-minute podcast master.`,
        });
      } else {
        const parts: string[] = [];
        if (ps.some((p) => p.to === 'h264')) parts.push('H.264 for every browser');
        const g2m = ps.some((p) => p.to === 'mp4');
        const m2g = ps.some((p) => p.to === 'gif');
        if (g2m || m2g) parts.push(g2m && m2g ? 'GIF ↔ MP4' : g2m ? 'GIF → MP4' : 'MP4 → GIF');
        out.push({
          cat: 'video',
          sub: parts.join(', ') + '.',
          rows: miniRows(
            'hevc',
            (ts) => [ts.find((t) => t.pair.to === 'h264'), ts.find((t) => t.pair.cat === 'audio')].filter((t): t is Target => !!t),
            (t) => (t.pair.cat === 'audio' ? `${t.pair.target} track` : t.pair.target.replace(' MP4', '')),
          ),
          cap: `A ${fmtDur(SAMPLES.hevc.dur!)} iPhone clip.`,
        });
      }
    }
    return out;
  });
  const TRY: [string, string][] = [
    ['photo', `PNG photo · ${SAMPLES.photo.w}×${SAMPLES.photo.h}`],
    ['meeting', `MP4 meeting · ${fmtDur(SAMPLES.meeting.dur!)} · ${Math.round(SAMPLES.meeting.size / MB)} MB`],
    ['hevc', `iPhone HEVC 10-bit · ${fmtDur(SAMPLES.hevc.dur!)}`],
  ];
  function pairHint(p: PairInfo): string {
    if (p.cat === 'image') {
      if (p.from === 'gif') return 'first frame';
      const e = enc[sampleFor(p)];
      const o = e?.out[p.to];
      if (!e || !o) return '';
      const d = delta(o.size, e.orig.size).text;
      return d ? `photo ${d}` : '';
    }
    if (p.cat === 'video') {
      if (p.to === 'h264') return 'plays everywhere';
      if (p.to === 'gif') return `≤ ${gifMaxSeconds(p)} s, ≤ ${gifMaxWidth(p)} px`;
      const s = sample('reaction');
      const t = targetsFor(s, pairs, capsBy).find((x) => x.pair.to === p.to && x.pair.cat === 'video');
      return t ? `about ${delta(predOf(s, t).size, s.size).text}` : '';
    }
    return '';
  }
  const audioGroups = $derived.by(() => {
    const by = new Map<string, PairInfo[]>();
    for (const p of pairs.filter((x) => x.cat === 'audio')) {
      if (!by.has(p.from)) by.set(p.from, []);
      by.get(p.from)!.push(p);
    }
    return [...by.entries()];
  });
  const running = $derived(queue?.running ?? null);
  const catPair = $derived(screen === 'category' && tgt ? tgt.pair : null);
  const docTitle = $derived(screen === 'hub' ? 'Convert' : screen === 'category' ? CAT_TITLE[cat] : benchTitle);
  const backLink = $derived.by((): [string, string] | null => {
    if (screen === 'hub') return null;
    if (screen === 'bench' && pagePair) return [CAT_TITLE[pagePair.cat], `/convert/${pagePair.cat}`];
    return ['Convert', '/convert'];
  });
  const subPath = $derived(screen === 'hub' ? '/convert' : screen === 'category' ? `/convert/${cat}` : pagePair ? `/convert/${pagePair.slug}` : '/convert');

  function meter(v: number, max: number) {
    const over = v > max;
    return { fill: over ? 100 : Math.max(2, (v / max) * 100), mark: over ? ((max / v) * 100).toFixed(1) : null };
  }
</script>

{#snippet mobileTopbar()}
  <span class="topbar-slot left">
    {#if backLink}<a class="mt-link" href={backLink[1]}><Icon name="back" /> {backLink[0]}</a>{/if}
  </span>
  <span class="topbar-slot center"><span class="mt-title">{docTitle}</span><span class="mt-subtitle">{subPath}</span></span>
  <span class="topbar-slot right"></span>
{/snippet}

{#snippet visSeg()}
  <span class="cv-seg" role="group" aria-label="Visibility of the new paste">
    {#each Object.entries(VIS) as [k, [l, ic]] (k)}
      <button type="button" aria-pressed={vis === k} onclick={() => (vis = k)}><Icon name={ic} /> {l}</button>
    {/each}
  </span>
{/snippet}

{#snippet mono(t: string)}<span class="cv-mono">{t}</span>{/snippet}

{#snippet pairIndex(only: Category | null)}
  {#if (!only || only === 'image') && pairs.some((p) => p.cat === 'image')}
    <div class="cv-pgroup">
      <h4>Images</h4>
      <div class="cv-pairs">
        {#each pairs.filter((p) => p.cat === 'image') as p (p.slug)}
          <a class="cv-pl" href="/convert/{p.slug}"><span>{p.title}</span><span>{pairHint(p)}</span></a>
        {/each}
      </div>
    </div>
  {/if}
  {#if (!only || only === 'audio') && audioGroups.length}
    <div class="cv-pgroup">
      <h4>Audio</h4>
      <div class="cv-alist">
        {#each audioGroups as [from, ps] (from)}
          <span class="s">From {SRC_LABEL[from] ?? from.toUpperCase()}{from === 'mp4' || from === 'mov' ? ' (sound)' : ''}</span>
          <span class="ts">{#each ps as p (p.slug)}<a href="/convert/{p.slug}">{p.target}</a>{/each}</span>
        {/each}
      </div>
    </div>
  {/if}
  {#if (!only || only === 'video') && pairs.some((p) => p.cat === 'video')}
    <div class="cv-pgroup">
      <h4>Video</h4>
      <div class="cv-pairs">
        {#each pairs.filter((p) => p.cat === 'video') as p (p.slug)}
          <a class="cv-pl" href="/convert/{p.slug}"><span>{p.title}</span><span>{pairHint(p)}</span></a>
        {/each}
      </div>
    </div>
  {/if}
{/snippet}

{#snippet bench(s: Source, ctx: 'category' | 'bench')}
  {@const m = benchModel(s, ctx)}
  <div class="cv-bench" role="group" aria-label="Results to choose from">
    <div class="cv-row ref">
      <span class="h"><span class="fmt">{m.fmt}</span><span class="cv-badge">Original</span></span>
      <span class="sz"><b>{m.orig}</b></span>
      <span class="bar"><i style="width:{m.origW}%"></i></span>
      <span class="facts">{#each m.facts as f, i (i)}<span>{f}</span>{/each}</span>
    </div>
    {#each m.rows as r, i (i)}
      {#if r.off}
        <div class="cv-row off" aria-disabled="true">
          <span class="h"><span class="radio"></span><span class="fmt">{r.label}</span></span>
          <span class="sz">—</span>
          <span class="facts"><span>{r.why}</span></span>
        </div>
      {:else}
        <button type="button" class="cv-row" class:sel={r.sel} disabled={r.disabled} aria-pressed={r.sel} onclick={() => pickTarget(r.to)}>
          <span class="h"><span class="radio"></span><span class="fmt">{r.label}</span>{#each r.badges as [c, t] (t)}<span class="cv-badge {c}">{t}</span>{/each}</span>
          <span class="sz"><b>{r.size}</b><span class="d {r.d.cls}">{r.d.text}</span></span>
          <span class="bar">
            {#if r.ghost}<i class="ghost" style="width:{r.ghost}%"></i>{/if}
            {#if r.prog}<i class="prog" style="width:{r.prog}%"></i>{/if}
            {#if r.fill}<i style="width:{r.fill}%"></i>{/if}
            <s style="left:{r.mark}%"></s>
          </span>
          <span class="facts">
            {#if r.extra}
              {#if r.extra.cls === 'acc'}<span class="w" style="color:var(--color-accent)">{r.extra.text}</span>
              {:else if r.extra.cls === 'acc b'}<span style="color:var(--color-accent);font-weight:600">{r.extra.text}</span>
              {:else if r.extra.cls === 'okt'}<span style="color:var(--color-success-text);font-weight:600">{r.extra.text}</span>
              {:else}<span class="{r.extra.cls}">{r.extra.text}</span>{/if}
            {/if}
            {#each r.facts as [c, t], j (j)}<span class="{c}">{t}</span>{/each}
            <span>{r.time} to convert</span>
          </span>
        </button>
      {/if}
    {/each}
  </div>
{/snippet}

{#snippet preview(s: Source, t: Target | null, ctx: 'category' | 'bench')}
  {@const pv = previewModel(s, t, ctx)}
  <div>
    <Split a={pv.a} b={pv.b} left={pv.left} right={pv.right} ar={pv.ar} note={pv.note} zoom={pv.zoomable && zoom ? ((s as Sample).zoom ?? [0.5, 0.5]) : null} bind:pos={split} />
    <div class="cv-split-bar">
      <span>{pv.foot}</span>
      {#if pv.zoomable}
        <span class="cv-seg" role="group" aria-label="Preview scale">
          <button type="button" aria-pressed={!zoom} onclick={() => (zoom = false)}>Fit</button>
          <button type="button" aria-pressed={zoom} onclick={() => (zoom = true)}>Zoom 3×</button>
        </span>
      {/if}
    </div>
  </div>
{/snippet}

{#snippet srcCard(s: Source)}
  {@const e = enc[s.key]}
  {@const thumb = s.kind === 'image' && e && !s.refuse ? e.orig.url : s.kind === 'video' ? (av[`${s.key}:-`]?.a ?? null) : null}
  <div class="cv-card" class:cv-refuse={!!s.refuse}>
    <div class="cv-src">
      <span class="cv-thumb">
        {#if thumb}<img src={thumb} alt="">{:else if s.refuse || s.kind === 'image'}<Icon name="file" />{:else if s.kind === 'audio'}<Icon name="audio" />{:else}<Icon name="video" />{/if}
      </span>
      <div style="min-width:0">
        <div class="cv-src-name">{s.name}</div>
        <div class="cv-src-meta">{srcMeta(s)}</div>
        <div class="cv-src-from">
          {#if origin === 'paste' && fromPaste}<Icon name="paste" /> From paste {@render mono(fromPaste.id)}
          {:else if pasteId}<Icon name="up" /> Uploaded into paste {@render mono(pasteId)}
          {:else}<Icon name="up" /> New upload, not sent yet{/if}
        </div>
      </div>
      {#if !busy && phase !== 'done'}<button type="button" class="btn chg" onclick={change}>Change</button>{/if}
    </div>
    {#if s.refuse?.kind === 'type'}
      {@const r = s.refuse}
      <div class="cv-why"><Icon name="warn" /><span>{r.message ? `Not converted: ${r.message}.` : `${r.label} can’t be converted: the server’s ffmpeg can’t read it.`}</span></div>
      <p>
        {CAT_WORD[s.kind]} it takes: {r.accepted}.{#if r.label === 'HEIC'} On an iPhone, set Camera › Formats to “Most Compatible” to shoot JPEG.{/if}
        {pasteId ? `The file is in paste ${pasteId}; nothing was converted.` : 'Nothing was uploaded.'}
      </p>
    {:else if s.refuse?.kind === 'size'}
      {@const r = s.refuse}
      <div class="cv-why">
        <Icon name="warn" />
        <span>{r.message ? `Not converted: ${r.message}.` : `Too big to convert: ${CAT_WORD[r.cat].toLowerCase()} can be ${fmtCapBytes(r.maxBytes)}${r.maxPixels ? ` and ${Math.round(r.maxPixels / 1e6)} megapixels` : ''}${r.maxSeconds && r.seconds != null ? ` and ${fmtDur(r.maxSeconds)} long` : ''} at most.`}</span>
      </div>
      <div class="cv-meter">
        {#if r.bytes && r.maxBytes}
          {@const mt = meter(r.bytes, r.maxBytes)}
          <span>File size</span><span class="t"><i style="width:{mt.fill}%"></i>{#if mt.mark}<s style="left:{mt.mark}%"></s>{/if}</span><span><b>{(r.bytes / MB).toFixed(1)} MiB</b> / {Math.round(r.maxBytes / MB)}</span>
        {/if}
        {#if r.pixels && r.maxPixels}
          {@const mt = meter(r.pixels, r.maxPixels)}
          <span>Pixels</span><span class="t"><i style="width:{mt.fill}%"></i>{#if mt.mark}<s style="left:{mt.mark}%"></s>{/if}</span><span><b>{Math.round(r.pixels / 1e6)} MP</b> / {Math.round(r.maxPixels / 1e6)}</span>
        {/if}
        {#if r.seconds && r.maxSeconds}
          {@const mt = meter(r.seconds, r.maxSeconds)}
          <span>Length</span><span class="t"><i style="width:{mt.fill}%"></i>{#if mt.mark}<s style="left:{mt.mark}%"></s>{/if}</span><span><b>{fmtDur(r.seconds)}</b> / {fmtDur(r.maxSeconds)}</span>
        {/if}
      </div>
      <p>
        {#if r.pixels && r.maxPixels && r.pixels > r.maxPixels}Scale it below {Math.round(r.maxPixels / 1e6)} MP first, or attach it to a paste as it is.{:else}Make it smaller first, or attach it to a paste as it is.{/if}
        {pasteId ? `The file is in paste ${pasteId}; nothing was converted.` : 'Nothing was uploaded.'}
      </p>
    {/if}
  </div>
{/snippet}

{#snippet resultPair(s: Source, t: Target)}
  {@const o = job!.output!}
  {@const os = origSize(s) ?? s.size}
  {@const v = origin === 'paste' && fromPaste ? fromPaste.visibility : vis}
  <div>
    <div class="cv-sec"><span>In paste <span class="cv-mono" style="text-transform:none;letter-spacing:0">{jobPid}</span></span> <small><Icon name={VIS[v]?.[1] ?? 'link'} /> {VIS[v]?.[0] ?? v}</small></div>
    <div class="cv-pair">
      <div class="cv-file">
        <span class="k">Original</span><span class="nm">{s.name}</span><span class="big">{fmtSize(os)}</span>
        <span class="m">{fmtLabel(s)}{s.w ? ` · ${s.w}×${s.h}` : ''}</span>
        <a class="btn small" href={origin === 'paste' && fromPaste ? fromPaste.dl : `/${jobPid}/dl`} download><Icon name="dl" /> Download</a>
      </div>
      <div class="arrow"><span>→</span><span>{delta(o.size, os).text}</span></div>
      <div class="cv-file new">
        <span class="k">New copy</span><span class="nm">{o.name}</span><span class="big">{fmtSize(o.size)}</span>
        <span class="m">{t.pair.target}{t.pair.cat === 'image' && o.width ? ` · ${o.width}×${o.height}` : ''}</span>
        <a class="btn small" href="/{jobPid}/files/{encodeURIComponent(o.name)}/dl" download><Icon name="dl" /> Download</a>
      </div>
    </div>
  </div>
{/snippet}

{#snippet laneCard()}
  {#if phase === 'queue-full'}
    <div class="cv-card">
      <div class="cv-sec">Your conversions waiting or running <small>{mine.length} of {MAX_WAITING}</small></div>
      <div class="cv-lane">
        {#each mine as r, i (rowId(r) ?? i)}
          <div class="j"><span class="n">{i + 1}</span><span class="nm">{rowName(r)}</span><button type="button" class="cv-link" style="font-size:12px" onclick={() => unqueue(r)}>Cancel</button></div>
        {/each}
      </div>
    </div>
  {:else}
    <div class="cv-card">
      <div class="cv-sec">The server’s line <small>one job at a time</small></div>
      <div class="cv-lane">
        {#each laneRows as j, i (i)}
          <div class="j" class:run={j.run} class:me={j.me}>
            <span class="n">{j.n}</span>
            <span class="nm">{#if j.me}<b>{j.name}</b>{:else}{j.name}{/if}{#if j.who} <span class="who">· {j.who}</span>{/if}</span>
            <span class="cv-subtle">{j.right}</span>
          </div>
        {/each}
      </div>
    </div>
  {/if}
{/snippet}

{#snippet action(s: Source, phone: boolean)}
  {@const t = tgt}
  {@const p = t && !s.refuse ? predOf(s, t) : null}
  {@const sizeTxt = p && p.size != null ? '~' + fmtSize(p.size) : '…'}
  {@const timeTxt = p ? timeText(p.time) + (waitSec ? ` after ~${fmtWait(waitSec)} wait` : '') : ''}
  {@const noBytes = s.sample && s.kind !== 'image'}
  {#if phase === 'refused-type' || phase === 'refused-size'}
    {#if phone}<div class="btns"><button type="button" class="btn primary" onclick={pickFile}>Pick another file</button></div>
    {:else}<div class="cv-act"><div class="sum">Nothing to convert yet.</div><button type="button" class="btn primary cv-big" onclick={pickFile}>Pick another file</button></div>{/if}
  {:else if phase === 'picked' || phase === 'cancelled' || phase === 'sending'}
    {@const label = phase === 'sending' ? 'Uploading…' : noBytes ? 'Pick a file to convert' : phase === 'cancelled' ? 'Convert again' : `Convert to ${t?.pair.target ?? ''}`}
    {#snippet note()}
      {#if phase === 'cancelled'}<div class="cv-msg info"><Icon name="x" /><span>Cancelled. Nothing was written; {s.name} is untouched.</span></div>{/if}
    {/snippet}
    {#if phone}
      {@render note()}
      <div class="sum"><span><b>{t?.pair.target ?? ''} {sizeTxt}</b></span><span>{timeTxt}</span></div>
      <div class="btns"><button type="button" class="btn primary" disabled={!t || phase === 'sending'} onclick={convert}>{label}</button></div>
    {:else}
      <div class="cv-act">
        {@render note()}
        <div class="sum"><span><b>{t?.pair.target ?? ''} {sizeTxt}</b></span> · <span>{timeTxt}</span></div>
        <div class="cv-dest">
          <span class="cv-muted">
            {#if origin === 'paste' && fromPaste}Goes into paste {@render mono(fromPaste.id)}, next to {s.name}.
            {:else if pasteId}Goes into paste {@render mono(pasteId)}, already holding {s.name}.
            {:else}Creates one paste holding {s.name} and {t ? outName(s.name, t.pair) : 'the copy'}.{/if}
          </span>
          {#if origin === 'upload' && !pasteId}{@render visSeg()}{/if}
        </div>
        <button type="button" class="btn primary cv-big" disabled={!t || phase === 'sending'} onclick={convert}>{label}</button>
      </div>
    {/if}
  {:else if phase === 'queued'}
    {@const m = `Waiting · ${aheadCount <= 1 ? 'next in line' : `${ordinal(aheadCount + 1)} in line`}${waitSec ? ` · starts in ~${fmtWait(waitSec)}` : ''}`}
    {#if phone}
      <div class="sum"><b>{m}</b></div><div class="cv-prog wait"><i></i></div>
      <div class="btns"><button type="button" class="btn" onclick={cancel}>Cancel</button></div>
    {:else}
      <div class="cv-act">
        <div class="sum"><b>{m}</b></div><div class="cv-prog wait"><i></i></div>
        <div class="cv-muted" style="font-size:12.5px">{#if origin === 'upload' && pasteId}Uploaded into paste {@render mono(pasteId)}. {/if}You can leave this page; the job keeps its place.</div>
        <button type="button" class="btn cv-big" onclick={cancel}>Cancel</button>
      </div>
    {/if}
  {:else if phase === 'converting'}
    {@const left = job?.etaSec ?? (p ? (p.time * (100 - progress)) / 100 : 0)}
    {@const m = `Converting to ${t?.pair.target ?? ''} · ${progress}% · ~${fmtWait(left)} left`}
    {#if phone}
      <div class="sum"><b>{m}</b></div><div class="cv-prog"><i style="width:{progress}%"></i></div>
      <div class="btns"><button type="button" class="btn" onclick={cancel}>Cancel</button></div>
    {:else}
      <div class="cv-act">
        <div class="sum"><b>{m}</b></div><div class="cv-prog"><i style="width:{progress}%"></i></div>
        <div class="cv-muted" style="font-size:12.5px">Cancel stops it at once; a stopped job leaves no partial file.</div>
        <button type="button" class="btn cv-big" onclick={cancel}>Cancel</button>
      </div>
    {/if}
  {:else if phase === 'failed' || phase === 'queue-full'}
    {@const full = phase === 'queue-full'}
    {@const msg = full
      ? `Not queued: you already have ${MAX_WAITING} conversions waiting or running, the most allowed. Cancel one${phone ? ' (list above)' : ''} or wait for them to finish.`
      : `Conversion failed: ${errMsg ?? 'the server could not convert it'}. Nothing was written.`}
    {@const off = full && mine.length >= MAX_WAITING}
    {@const label = full ? (off ? 'Try again when a place frees' : 'Convert now') : 'Try again'}
    {#if phone}
      <div class="cv-msg err"><Icon name="warn" /><span>{msg}</span></div>
      <div class="btns"><button type="button" class="btn primary" disabled={off} onclick={convert}>{label}</button></div>
    {:else}
      <div class="cv-act">
        <div class="cv-msg err"><Icon name="warn" /><span>{msg}</span></div>
        <div class="cv-btnrow"><button type="button" class="btn primary cv-big" disabled={off} onclick={convert}>{label}</button></div>
      </div>
    {/if}
  {:else if phase === 'done' && job?.output && t}
    {@const o = job.output}
    {@const dl = `/${jobPid}/files/${encodeURIComponent(o.name)}/dl`}
    {#if phone}
      <div class="btns"><a class="btn primary" href={dl} download><Icon name="dl" /> Download {t.pair.target}</a><a class="btn ghost" href="/{jobPid}">Open paste</a></div>
    {:else}
      <div class="cv-act">
        <div class="cv-msg ok"><Icon name="ok" /><span>{o.name} added next to {s.name} in paste {@render mono(jobPid ?? '')}. Both can be downloaded.</span></div>
        <div class="cv-btnrow"><a class="btn primary cv-big" href={dl} download><Icon name="dl" /> Download {t.pair.target}</a><a class="btn cv-big" href="/{jobPid}">Open paste {jobPid}</a></div>
      </div>
    {/if}
  {/if}
{/snippet}

{#snippet dropZone(h: string, p: string, sampleKey: string | null)}
  <div
    class="cv-drop"
    class:over={dragOver}
    role="group"
    aria-label="Pick a file"
    ondragover={(e) => {
      e.preventDefault();
      dragOver = true;
    }}
    ondragleave={() => (dragOver = false)}
    ondrop={(e) => {
      e.preventDefault();
      dragOver = false;
      takeFile(e.dataTransfer?.files[0]);
    }}
  >
    <Icon name="up" />
    <h3>{h}</h3>
    <p>{p}</p>
    <div class="cv-btnrow">
      <button type="button" class="btn primary cv-big" onclick={pickFile} disabled={reading}>{reading ? 'Reading…' : 'Pick a file'}</button>
      <button type="button" class="btn cv-big" onclick={() => (picker = true)}>From a paste</button>
    </div>
    {#if sampleKey}<button type="button" class="cv-link" style="font-size:13px" onclick={() => useSample(sampleKey)}>or try the sample {SAMPLES[sampleKey].name}</button>{/if}
  </div>
{/snippet}

<Base {base} title={docTitle} navPage="convert" {mobileTopbar}>
  <div class="cv-main">
    <div class="cv-scroll">
      <div class="cv-wrap">
        {#if !formats}
          <div class="cv-eyebrow">Tools</div>
          <h1 class="cv-h1">Convert a file</h1>
          <div class="cv-msg err"><Icon name="warn" /><span>Conversions are not available right now: the conversion service did not answer. Try again in a minute.</span></div>
        {:else if screen === 'hub'}
          <div class="cv-eyebrow">Tools</div>
          <h1 class="cv-h1">Convert a file</h1>
          <p class="cv-lead">Pick a file and see what every format would give you: the size, what is kept and lost, and how long it takes. Choose the result you want. The original always stays.</p>
          <div class="cv-hero-hub">
            {@render dropZone('Pick a file to compare its results', 'Images, audio and video. Or drop it here.', null)}
            <div class="cv-card">
              <div class="cv-sec">Or try one of these <small>synthetic samples</small></div>
              <div class="cv-try">
                {#each TRY as [k, d] (k)}
                  <button type="button" onclick={() => useSample(k)}>
                    <span class="ic">{#if enc[k]}<img src={enc[k].orig.url} alt="">{:else if SAMPLES[k].kind === 'audio'}<Icon name="audio" />{:else}<Icon name="video" />{/if}</span>
                    <span style="min-width:0"><span class="n" style="display:block">{SAMPLES[k].name}</span><span class="s">{d}</span></span>
                    <span class="go">Compare →</span>
                  </button>
                {/each}
              </div>
            </div>
          </div>
          <div class="cv-cats">
            {#each hubCats as c (c.cat)}
              <a class="cv-card cv-cat" href="/convert/{c.cat}">
                <h3>{CAT_TITLE[c.cat]}</h3>
                <p>{c.sub}</p>
                <div class="cv-mini">
                  {#each c.rows as r (r.l)}
                    <span class="l">{r.l}</span><span class="t {r.cls}"><i style="width:{r.w}%"></i></span><span class="v">{r.v ? fmtSize(r.v) : '…'}</span>
                  {/each}
                </div>
                <p class="cv-subtle">{c.cap}</p>
              </a>
            {/each}
          </div>
          <h2 class="cv-sec" style="margin-top:30px">Every pair <small>{pairs.length} pages, each one linkable</small></h2>
          {@render pairIndex(null)}
          <div class="cv-laneline">
            <span class="cv-dot"></span>
            {#if running}
              One conversion runs at a time on this server. Now: <b>{rowName(running)}</b>,&nbsp;{Math.round((running.progress ?? 0) * 100)}% · {queue?.waiting.length ?? 0} waiting
            {:else if queue}
              One conversion runs at a time on this server. Nothing is converting now.
            {:else}
              One conversion runs at a time on this server.
            {/if}
          </div>
        {:else if screen === 'category' && cur}
          <div class="cv-crumb"><a href="/convert">Convert</a><span>/</span><span>{CAT_TITLE[cat]}</span></div>
          <h1 class="cv-h1">{CAT_H1[cat]}</h1>
          <p class="cv-lead">{categoryLead(formats, cat)}</p>
          <div class="cv-grid">
            <div class="cv-col">
              <div class="cv-split-bar" style="margin:0">
                <span class="cv-seg" role="group" aria-label="Sample">
                  {#each CAT_SAMPLES[cat] as [, l], i (l)}
                    <button type="button" aria-pressed={i === catIdx} onclick={() => {
                      catIdx = i;
                      zoom = false;
                    }}>{l}</button>
                  {/each}
                </span>
              </div>
              {@render preview(cur, tgt, 'category')}
            </div>
            <div class="cv-col">
              <div>
                <div class="cv-sec">{cur.name} becomes <small>tap a result to preview it</small></div>
                {@render bench(cur, 'category')}
              </div>
              <div class="cv-btnrow">
                {#if catPair}<a class="btn primary" href="/convert/{catPair.slug}">Convert a file: {catPair.title} →</a>{/if}
                <button type="button" class="btn" onclick={pickFile}>Compare your own file</button>
              </div>
            </div>
          </div>
          <h2 class="cv-sec" style="margin-top:32px">Pairs</h2>
          {@render pairIndex(cat)}
          <h2 class="cv-sec" style="margin-top:28px">Limits</h2>
          <div class="cv-limits">
            {#each limitBoxes(formats, cat) as [b, t] (b)}<div><b>{b}</b>{t}</div>{/each}
            <div><b>One at a time</b>The server converts one file at a time; you can have {MAX_WAITING} waiting or running.</div>
          </div>
        {:else}
          {@const pr = pagePair}
          {@const s = src}
          <div class="cv-crumb">
            <a href="/convert">Convert</a><span>/</span>
            {#if pr}<a href="/convert/{pr.cat}">{CAT_TITLE[pr.cat]}</a><span>/</span><span>{pr.title}</span>{:else}<span>Pick a file</span>{/if}
          </div>
          <h1 class="cv-h1">{benchTitle}</h1>
          {#if !s}
            <p class="cv-lead">
              {#if pr}Pick {article(srcLabel)}. Compare {pr.target} with the other formats it could become, then convert. The original stays; both files end up in one paste.{:else}Pick a file to see every format it can become.{/if}
            </p>
          {/if}
          <div class="cv-grid">
            <div class="cv-col">
              {#if !s}
                {@render dropZone(pr ? `Pick ${article(srcLabel)}` : 'Pick a file', `${pr ? limitsLine(formats, pr.cat) : 'Images, audio and video.'} You will see every result before anything is converted.`, pr ? sampleFor(pr) : null)}
              {:else}
                {#if phase === 'done' && tgt && job?.output}{@render resultPair(s, tgt)}{:else}{@render srcCard(s)}{/if}
                {#if !s.refuse}{@render preview(s, tgt, 'bench')}{/if}
              {/if}
            </div>
            <div class="cv-col">
              {#if !s}
                <div class="cv-card flat">
                  <div class="cv-sec">What you will see</div>
                  <p class="cv-muted" style="margin:0;font-size:13px">Each format the file can become, side by side: its size, what it keeps or loses, the time it takes and the wait in line. A preview shows the difference.</p>
                </div>
              {:else if !s.refuse}
                <div>
                  <div class="cv-sec">{phase === 'done' ? 'Converted, beside the rest' : 'Pick the result you want'} <small>{phase === 'done' ? 'tap another to convert again' : 'sizes predicted'}</small></div>
                  {@render bench(s, 'bench')}
                </div>
                <div class="cv-card cv-desk-act">{@render action(s, false)}</div>
                {#if phase === 'picked' || phase === 'cancelled'}
                  <div class="cv-card cv-ph-only">
                    <div class="cv-sec">Where it goes</div>
                    <div class="cv-dest">
                      <span class="cv-muted">
                        {#if origin === 'paste' && fromPaste}Into paste {@render mono(fromPaste.id)}, next to {s.name}.
                        {:else if pasteId}Into paste {@render mono(pasteId)}, which already holds {s.name}.
                        {:else}One new paste holding {s.name} and {tgt ? outName(s.name, tgt.pair) : 'the copy'}.{/if}
                      </span>
                      {#if origin === 'upload' && !pasteId}{@render visSeg()}{/if}
                    </div>
                  </div>
                {/if}
                {#if phase === 'queued' || phase === 'converting' || phase === 'queue-full'}{@render laneCard()}{/if}
              {:else}
                {@const r = s.refuse}
                {@const offTs = uniq(pairs.filter((p) => p.cat === s.kind && p.to !== s.fmt).map((p) => p.target))}
                <div>
                  <div class="cv-sec">Results</div>
                  <div class="cv-bench">
                    {#each offTs as l (l)}
                      <div class="cv-row off" aria-disabled="true">
                        <span class="h"><span class="radio"></span><span class="fmt">{l}</span></span>
                        <span class="sz">—</span>
                        <span class="facts"><span>{r.kind === 'type' ? `Needs ${article(acceptedList(s.kind, 'or'))}` : `Over the ${s.kind === 'image' ? 'image' : s.kind} limit`}</span></span>
                      </div>
                    {/each}
                  </div>
                </div>
                <div class="cv-card cv-desk-act">{@render action(s, false)}</div>
              {/if}
            </div>
          </div>
        {/if}
      </div>
    </div>
    {#if formats && screen === 'bench'}
      <div class="cv-bar">
        {#if src}{@render action(src, true)}
        {:else}
          <div class="btns"><button type="button" class="btn primary" onclick={pickFile}>Pick a file</button><button type="button" class="btn ghost" onclick={() => (picker = true)}>From a paste</button></div>
        {/if}
      </div>
    {/if}
    <!-- Native modal: focus stays in it, Escape and the backdrop close it, focus returns to the opener. -->
    <dialog class="cv-sheet" aria-labelledby="cv-sheet-h" use:modalDialog={{ open: picker, onclose: () => (picker = false) }}>
      <header>
        <h2 id="cv-sheet-h">Pick from one of your pastes</h2>
        <button type="button" class="icon-btn" aria-label="Close" onclick={() => (picker = false)}><Icon name="x" /></button>
      </header>
      <div class="body">
        {#if !base.authenticated}
          <p class="cv-muted" style="padding:10px 16px;margin:0;font-size:13px">Sign in to pick a file from your pastes.</p>
        {:else if !pastes.length}
          <p class="cv-muted" style="padding:10px 16px;margin:0;font-size:13px">None of your pastes holds a file yet. Pick one from this device instead.</p>
        {/if}
        {#each pastes as p (p.id)}
          <div class="grp"><Icon name={VIS[p.visibility]?.[1] ?? 'link'} /> <b>{p.title}</b> {@render mono(p.id)}</div>
          {#each p.files as f (f.name)}
            {@const why = fits(f)}
            {@const k = fileKind(f)}
            {@const thumb = k === 'image' && f.size <= thumbCap}
            <button type="button" class="cv-opt" disabled={!!why} onclick={() => useFile(p, f)}>
              <span class="ic" use:thumbOf={f}>{#if thumb}<img src={f.url} alt="" loading="lazy">{:else if k === 'image'}<Icon name="image" />{:else if k === 'doc'}<Icon name="file" />{:else if k === 'audio'}<Icon name="audio" />{:else}<Icon name="video" />{/if}</span>
              <span style="min-width:0"><span class="n" style="display:block">{f.label}</span><span class="s">{fileDesc(f)}</span></span>
              <span class="r">{why ?? 'Use'}</span>
            </button>
          {/each}
        {/each}
      </div>
    </dialog>
    <input
      type="file"
      hidden
      bind:this={fileInput}
      onchange={(e) => {
        const el = e.currentTarget;
        takeFile(el.files?.[0]);
        el.value = '';
      }}
    />
  </div>
</Base>
