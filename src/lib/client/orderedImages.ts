// Paces and orders a paste's images (paste#14, #16). Every image already has
// its real src ($lib/lazyImages): eager at the top, loading="lazy" below. This
// only makes that better, and never makes an image depend on it:
//
// - It promotes lazy images to eager in page order, a few at a time: those in
//   or near the viewport first, then everything else from the top down, so the
//   reader never has an empty picture above them.
// - It holds back (data-pending) a picture that finished before an image above
//   it, so pictures appear top to bottom. The hold is capped at HOLD_MS: a slow
//   or broken image above never keeps one below hidden for long.
// - Teardown releases every hold. A picture is never left hidden.

/** How many promoted images are fetched at the same time. */
export const CONCURRENCY = 6;
/** "Near-visible": this many viewport heights above and below count as in view. */
export const MARGIN = 1;
/** The longest a finished picture waits for the ones above it. */
export const HOLD_MS = 2500;

/**
 * The index of the next image to start, or -1. `tops`/`bottoms` are each
 * image's position (in page order) in the same coordinates as `viewTop`;
 * `started` says which have begun.
 */
export function nextImage(
  tops: number[],
  bottoms: number[],
  started: boolean[],
  viewTop: number,
  viewHeight: number,
): number {
  const lo = viewTop - MARGIN * viewHeight;
  const hi = viewTop + viewHeight + MARGIN * viewHeight;
  let first = -1;
  for (let i = 0; i < started.length; i++) {
    if (started[i]) continue;
    if (bottoms[i] > lo && tops[i] < hi) return i;
    if (first < 0) first = i;
  }
  return first;
}

/** Which held pictures may show: each settled one with every image above it settled. */
export function releasable(settled: boolean[]): number {
  let k = 0;
  while (k < settled.length && settled[k]) k++;
  return k;
}

export function loadInOrder(root: ParentNode): () => void {
  const imgs = Array.from(root.querySelectorAll<HTMLImageElement>('.markdown-body img, img.tile-media'));
  const settled = imgs.map((img) => img.complete);
  // Lazy images the browser has not started yet are ours to start, in order.
  const started = imgs.map((img) => img.loading !== 'lazy' || img.complete);
  let stopped = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const unlisten: (() => void)[] = [];

  const release = (img: HTMLImageElement) => img.removeAttribute('data-pending');
  const flush = () => {
    const k = releasable(settled);
    for (let i = 0; i < k; i++) release(imgs[i]);
  };
  const inFlight = () => imgs.reduce((n, _img, i) => n + (started[i] && !settled[i] ? 1 : 0), 0);

  const pump = () => {
    if (stopped) return;
    let room = CONCURRENCY - inFlight();
    if (room <= 0) return;
    // Viewport coordinates: the paste scrolls inside .article-shell, not the window.
    const tops: number[] = [], bottoms: number[] = [];
    for (const img of imgs) {
      const r = img.getBoundingClientRect();
      tops.push(r.top);
      bottoms.push(r.bottom);
    }
    while (room-- > 0) {
      const i = nextImage(tops, bottoms, started, 0, innerHeight);
      if (i < 0) return;
      started[i] = true;
      imgs[i].loading = 'eager';
    }
  };

  imgs.forEach((img, i) => {
    if (settled[i]) return;
    // Held only while something above it is unfinished, and never for long.
    if (!settled.slice(0, i).every(Boolean)) img.setAttribute('data-pending', '');
    const done = () => {
      if (settled[i]) return;
      settled[i] = true;
      started[i] = true;
      if (stopped) return;
      flush();
      if (img.hasAttribute('data-pending')) {
        const t = setTimeout(() => {
          timers.delete(t);
          release(img);
        }, HOLD_MS);
        timers.add(t);
      }
      pump();
    };
    img.addEventListener('load', done);
    img.addEventListener('error', done);
    unlisten.push(() => {
      img.removeEventListener('load', done);
      img.removeEventListener('error', done);
    });
  });

  let frame = 0;
  const onScroll = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      pump();
    });
  };
  // Capture: scroll does not bubble, and the scrolling element is not the window.
  addEventListener('scroll', onScroll, { passive: true, capture: true });
  addEventListener('resize', onScroll, { passive: true });
  flush();
  pump();

  return () => {
    stopped = true;
    removeEventListener('scroll', onScroll, { capture: true });
    removeEventListener('resize', onScroll);
    if (frame) cancelAnimationFrame(frame);
    for (const t of timers) clearTimeout(t);
    for (const u of unlisten) u();
    for (const img of imgs) release(img);
  };
}
