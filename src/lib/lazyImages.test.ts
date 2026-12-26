import { describe, expect, it } from 'vitest';
import { EAGER, lazyImages } from './lazyImages';
import { nextImage, releasable } from './client/orderedImages';

describe('lazyImages (paste#14, #16)', () => {
  const html = Array.from({ length: 5 }, (_, i) => `<p><img src="/abc12345/files/${i + 1}.png" alt="${i + 1}"></p>`).join('\n');
  const out = lazyImages(html);
  const imgs = [...out.matchAll(/<img [^>]*>/g)].map((m) => m[0]);

  it('every image keeps its real src: nothing depends on a script to load it', () => {
    expect(imgs).toHaveLength(5);
    imgs.forEach((t, i) => expect(t).toContain(`src="/abc12345/files/${i + 1}.png"`));
    expect(out).not.toContain('data-src');
  });

  it('the first images load at once, the first with high priority; the rest are lazy', () => {
    expect(imgs[0]).toContain('fetchpriority="high"');
    for (const t of imgs.slice(0, EAGER)) expect(t).not.toContain('loading=');
    for (const t of imgs.slice(EAGER)) expect(t).toContain('loading="lazy"');
  });

  it('leaves an image that already says how to load alone, and HTML without images untouched', () => {
    expect(lazyImages('<img src="x.png" loading="eager">')).toBe('<img src="x.png" loading="eager">');
    expect(lazyImages('<p>no images</p>')).toBe('<p>no images</p>');
  });
});

describe('releasable', () => {
  it('shows a picture only once every image above it has settled', () => {
    expect(releasable([true, true, false, true])).toBe(2);
    expect(releasable([false, true])).toBe(0);
    expect(releasable([true, true])).toBe(2);
  });
});

describe('nextImage', () => {
  // Ten 100px images stacked from y=0; viewport 200px tall.
  const tops = Array.from({ length: 10 }, (_, i) => i * 100);
  const bottoms = tops.map((t) => t + 100);
  const none = () => tops.map(() => false);
  const order = (viewTop: number) => {
    const started = none();
    const out: number[] = [];
    for (let i; (i = nextImage(tops, bottoms, started, viewTop, 200)) >= 0; ) {
      started[i] = true;
      out.push(i);
    }
    return out;
  };

  it('at the top of the page, starts strictly top to bottom', () => {
    expect(order(0)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('mid-page, starts the visible and near-visible ones first in page order, then fills from the top', () => {
    // In view: 600–800; one viewport either side: 400–1000.
    expect(order(600)).toEqual([4, 5, 6, 7, 8, 9, 0, 1, 2, 3]);
  });

  it('returns -1 once everything has started', () => {
    expect(nextImage(tops, bottoms, tops.map(() => true), 0, 200)).toBe(-1);
  });
});
