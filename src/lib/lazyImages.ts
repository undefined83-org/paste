// paste#14/#16: images on a paste load top to bottom, nearest the reader first.
//
// Every rendered <img> KEEPS ITS REAL src. The first EAGER images load straight
// away; the rest carry loading="lazy", so the browser alone already loads each
// one as the reader scrolls to it. client/orderedImages.ts only improves on
// that: it starts the next images in page order and holds a picture back until
// the ones above it have arrived. If that script is slow, fails, or never runs,
// nothing is lost -- the page is an ordinary lazily loaded page (paste#16: the
// earlier data-src version left images blank when the loader did not run).

/** Loaded at once, in order: the first screen of a paste. */
export const EAGER = 2;

const imgRE = /<img\s([^>]*?)\/?>/g;

export function lazyImages(html: string): string {
  let n = 0;
  return html.replace(imgRE, (m, attrs: string) => {
    if (/\sloading=|^loading=/.test(' ' + attrs)) return m;
    const i = n++;
    const extra = i < EAGER ? (i === 0 ? ' fetchpriority="high"' : '') : ' loading="lazy"';
    return `<img ${attrs.trimEnd()}${extra} decoding="async">`;
  });
}
