// Markdown → sanitised HTML (Go: internal/render/render.go + paste.go).
//
// Go pipeline: goldmark (GFM: tables, strikethrough, linkify, task lists;
// auto heading IDs; hard wraps; raw HTML NOT passed through — goldmark prints
// `<!-- raw HTML omitted -->` instead) → <img>→<video> regex rewrite →
// bluemonday UGCPolicy plus a few allowances. This file reproduces each step
// with marked + sanitize-html:
//
//   * marked is configured for GFM + breaks, and its renderer is overridden
//     where goldmark's output differs: headings carry goldmark's auto ID
//     (same algorithm, same de-duplication), raw HTML is replaced by the same
//     omitted-comment, and table cells carry no alignment (goldmark's HTML5
//     mode emits `style="text-align:…"`, which bluemonday then strips, so Go
//     output has no alignment at all).
//   * the bluemonday policy is reimplemented as a sanitize-html
//     transformTags hook: per-element attrs, then global attrs, each with the
//     same value regexes; URL attributes must parse and use http/https/mailto
//     or be relative; every <a href> gets rel="nofollow"; elements bluemonday
//     only keeps with attributes (a, img, input, …) lose their tag (content
//     kept) when nothing survives.
//
// Serialisation differs from Go byte-wise (Go's x/net/html re-escapes `"` in
// text as `&#34;`, sanitize-html leaves it literal); the parsed DOM is the
// same. render.test.ts checks that against outputs captured from the Go code.
import { Marked, type Renderer, type Tokens } from 'marked';
import sanitizeHtml from 'sanitize-html';
import { randomBytes } from 'node:crypto';
import type { LivePart } from '#lib/live.ts';

// ── goldmark auto heading IDs (parser/parser.go ids.Generate) ──────────
function newIdGenerator() {
  const seen = new Set<string>();
  return (value: string): string => {
    // util.TrimLeftSpace/TrimRightSpace: ASCII whitespace only.
    const v = value.replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, '');
    let out = '';
    for (const ch of v) {
      const c = ch.codePointAt(0)!;
      if (c >= 0x80) continue; // multi-byte UTF-8 sequences are dropped
      if ((c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39)) out += ch;
      else if (c >= 0x41 && c <= 0x5a) out += ch.toLowerCase();
      else if (' \t\n\v\f\r-_'.includes(ch)) out += '-';
    }
    if (out === '') out = 'heading';
    if (!seen.has(out)) {
      seen.add(out);
      return out;
    }
    for (let i = 1; ; i++) {
      const n = `${out}-${i}`;
      if (!seen.has(n)) {
        seen.add(n);
        return n;
      }
    }
  };
}

type Rewrite = (url: string) => string;

function toHTML(src: string, rewrite: Rewrite | null, liveCode?: (source: string) => string): string {
  const genId = newIdGenerator();
  // A fence inside a quote or list would split the HTML across open tags, so only top-level ones run.
  const topLevel = new WeakSet<object>();
  const md = new Marked({
    gfm: true,
    breaks: true, // goldmark html.WithHardWraps()
    hooks: {
      processAllTokens(tokens) {
        for (const token of tokens) topLevel.add(token);
        return tokens;
      },
    },
    walkTokens(token) {
      // Go walks the AST mutating *ast.Link and *ast.Image destinations.
      // CommonMark <scheme:…> autolinks and GFM bare URLs are ast.AutoLink
      // there, which the walk does not touch — marked flags those `autolink`.
      if (!rewrite) return;
      if (token.type === 'image') token.href = rewrite(token.href);
      else if (token.type === 'link' && !(token as Tokens.Link & { autolink?: boolean }).autolink) {
        token.href = rewrite(token.href);
      }
    },
    renderer: {
      code(token: Tokens.Code) {
        if (liveCode && topLevel.has(token) && /^html\s+live$/i.test(token.lang?.trim() ?? '')) return liveCode(token.text);
        return false;
      },
      heading(this: Renderer, token: Tokens.Heading) {
        // goldmark takes the ID from the heading's LAST source line
        // (generateAutoHeadingID); for setext headings that is the last
        // line of the paragraph text.
        const lines = token.text.split('\n');
        const id = genId(lines[lines.length - 1]);
        return `<h${token.depth} id="${id}">${this.parser.parseInline(token.tokens)}</h${token.depth}>\n`;
      },
      html(token: Tokens.HTML | Tokens.Tag) {
        const block = (token as Tokens.HTML).block;
        return block ? '<!-- raw HTML omitted -->\n' : '<!-- raw HTML omitted -->';
      },
      tablecell(this: Renderer, token: Tokens.TableCell) {
        const tag = token.header ? 'th' : 'td';
        return `<${tag}>${this.parser.parseInline(token.tokens)}</${tag}>\n`;
      },
      // goldmark's table layout: newline after <tbody>, and no <tbody> at
      // all when there are no body rows.
      table(this: Renderer, token: Tokens.Table) {
        const row = (cells: Tokens.TableCell[]) => '<tr>\n' + cells.map((c) => this.tablecell(c)).join('') + '</tr>\n';
        let out = '<table>\n<thead>\n' + row(token.header) + '</thead>\n';
        if (token.rows.length) out += '<tbody>\n' + token.rows.map(row).join('') + '</tbody>\n';
        return out + '</table>\n';
      },
      // goldmark writes "\n" after <br> (hard wraps and hard breaks alike).
      br() {
        return '<br>\n';
      },
      // goldmark renderListItem/renderTextBlock: "\n" after <li> unless the
      // first child is a (tight) text block; "\n" after a text block that
      // has a following sibling.
      listitem(this: Renderer, item: Tokens.ListItem) {
        const toks = item.tokens.filter((t) => t.type !== 'space');
        const first = toks.find((t) => t.type !== 'checkbox');
        let out = '<li>' + (first && first.type !== 'text' ? '\n' : '');
        toks.forEach((t, i) => {
          out += this.parser.parse([t]);
          if (t.type === 'text' && i < toks.length - 1) out += '\n';
        });
        return out + '</li>\n';
      },
    },
  });
  return md.parse(src, { async: false }) as string;
}

// ── img → video rewrite (render.go rewriteVideoImages) ────────────────
const videoExt = new Set(['.mp4', '.webm', '.mov', '.m4v']);
const imgToVideoRE = /<img\s+([^>]*?)src="([^"]+)"([^>]*?)\/?>/g;
const videoTag = (src: string) => `<video controls preload="metadata" src="${src}"></video>`;

export function rewriteVideoImages(html: string): string {
  return html.replace(imgToVideoRE, (m, _a: string, src: string) => {
    let path = src;
    const q = path.search(/[?#]/);
    if (q >= 0) path = path.slice(0, q);
    const dot = path.lastIndexOf('.');
    if (dot < 0) return m;
    return videoExt.has(path.slice(dot).toLowerCase()) ? videoTag(src) : m;
  });
}

function rewriteVideoImagesByType(html: string, isVideo: (url: string) => boolean): string {
  return html.replace(imgToVideoRE, (m, _a: string, src: string) => (isVideo(src) ? videoTag(src) : m));
}

// ── bluemonday UGCPolicy + render.go allowances ───────────────────────
const RE = {
  cellAlign: /^(center|justify|left|right|char)$/i,
  cellVAlign: /^(baseline|bottom|middle|top)$/i,
  direction: /^(rtl|ltr)$/i,
  imageAlign: /^(left|right|top|texttop|middle|absmiddle|baseline|bottom|absbottom)$/i,
  integer: /^[0-9]+$/,
  iso8601: /^[0-9]{4}(-[0-9]{2}(-[0-9]{2}([ T][0-9]{2}(:[0-9]{2}){1,2}(.[0-9]{1,6})?Z?([+-][0-9]{2}:[0-9]{2})?)?)?)?$/,
  listType: /^(circle|disc|square|a|A|i|I|1)$/i,
  spaceSeparatedTokens: /^([\s\p{L}\p{N}_-]+)$/u,
  number: /^[-+]?[0-9]*\.?[0-9]+([eE][-+]?[0-9]+)?$/,
  numberOrPercent: /^[0-9]+[%]?$/,
  paragraph: /^[\p{L}\p{N}\s\-_',[\]!./\\()]*$/u,
};

// null = any value. Arrays keep bluemonday's "any policy matches" semantics.
type AttrPolicy = RegExp | null;
type Policies = Record<string, AttrPolicy[]>;

const globalAttrs: Policies = {
  dir: [RE.direction],
  lang: [/[a-zA-Z]{2,20}/], // unanchored in bluemonday, kept as-is
  id: [/[a-zA-Z0-9:\-_.]+/], // unanchored in bluemonday, kept as-is
  title: [RE.paragraph],
};

const elAttrs: Record<string, Policies> = {};
function allow(attrs: string[], re: AttrPolicy, els: string[]) {
  for (const el of els) {
    elAttrs[el] ??= {};
    for (const a of attrs) (elAttrs[el][a] ??= []).push(re);
  }
}
const allowedElements = new Set<string>();
function allowElements(...els: string[]) {
  els.forEach((e) => allowedElements.add(e));
}

// UGCPolicy (bluemonday policies.go), in source order.
allow(['open'], /^(|open)$/i, ['details']);
allowElements('article', 'aside', 'figure', 'section', 'summary', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hgroup');
allow(['cite'], null, ['blockquote']);
allowElements('br', 'div', 'hr', 'p', 'span', 'wbr');
allow(['href'], null, ['a']);
allow(['name'], /^([\p{L}\p{N}_-]+)$/u, ['map']);
allow(['alt'], RE.paragraph, ['area']);
allow(['coords'], /^([0-9]+,)+[0-9]+$/, ['area']);
allow(['href'], null, ['area']);
allow(['rel'], RE.spaceSeparatedTokens, ['area']);
allow(['shape'], /^(default|circle|rect|poly)$/i, ['area']);
allow(['usemap'], /^#[\p{L}\p{N}_-]+$/iu, ['img']);
allowElements('abbr', 'acronym', 'cite', 'code', 'dfn', 'em', 'figcaption', 'mark', 's', 'samp', 'strong', 'sub', 'sup', 'var');
allow(['cite'], null, ['q']);
allow(['datetime'], RE.iso8601, ['time']);
allowElements('b', 'i', 'pre', 'small', 'strike', 'tt', 'u');
allow(['dir'], RE.direction, ['bdi', 'bdo']);
allowElements('rp', 'rt', 'ruby');
allow(['cite'], RE.paragraph, ['del', 'ins']);
allow(['datetime'], RE.iso8601, ['del', 'ins']);
// AllowLists
allow(['type'], RE.listType, ['ol', 'ul']);
allow(['type'], RE.listType, ['li']);
allow(['value'], RE.integer, ['li']);
allowElements('dl', 'dt', 'dd');
// AllowTables
allow(['height', 'width'], RE.numberOrPercent, ['table']);
allow(['summary'], RE.paragraph, ['table']);
allowElements('caption');
allow(['align'], RE.cellAlign, ['col', 'colgroup']);
allow(['height', 'width'], RE.numberOrPercent, ['col', 'colgroup']);
allow(['span'], RE.integer, ['colgroup', 'col']);
allow(['valign'], RE.cellVAlign, ['col', 'colgroup']);
allow(['align'], RE.cellAlign, ['thead', 'tr']);
allow(['valign'], RE.cellVAlign, ['thead', 'tr']);
allow(['abbr'], RE.paragraph, ['td', 'th']);
allow(['align'], RE.cellAlign, ['td', 'th']);
allow(['colspan', 'rowspan'], RE.integer, ['td', 'th']);
allow(['headers'], RE.spaceSeparatedTokens, ['td', 'th']);
allow(['height', 'width'], RE.numberOrPercent, ['td', 'th']);
allow(['scope'], /(?:row|col)(?:group)?/i, ['td', 'th']);
allow(['valign'], RE.cellVAlign, ['td', 'th']);
allow(['nowrap'], /|nowrap/i, ['td', 'th']);
allow(['align'], RE.cellAlign, ['tbody', 'tfoot']);
allow(['valign'], RE.cellVAlign, ['tbody', 'tfoot']);
allow(['value', 'min', 'max', 'low', 'high', 'optimum'], RE.number, ['meter']);
allow(['value', 'max'], RE.number, ['progress']);
// AllowImages
allow(['align'], RE.imageAlign, ['img']);
allow(['alt'], RE.paragraph, ['img']);
allow(['height', 'width'], RE.numberOrPercent, ['img']);
allow(['src'], null, ['img']);
// render.go additions
allow(['class'], RE.spaceSeparatedTokens, ['code', 'pre', 'span']);
allow(['id'], RE.spaceSeparatedTokens, ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
allow(['type', 'checked', 'disabled'], null, ['input']);
allow(['controls', 'preload', 'muted', 'loop', 'playsinline', 'poster'], null, ['video']);
allow(['src', 'type'], null, ['video', 'source']);
allowElements('video', 'source');
for (const el of Object.keys(elAttrs)) allowedElements.add(el);

// bluemonday addDefaultElementsWithoutAttrs, restricted to what this policy
// allows. An allowed element NOT in here (a, img, input, source, area, map,
// bdo, meter, progress) loses its tag when no attribute survives.
const allowedWithoutAttrs = new Set(
  ('abbr acronym address article aside audio b bdi blockquote body br button canvas caption center cite code col ' +
    'colgroup datalist dd del details dfn div dl dt em fieldset figcaption figure footer h1 h2 h3 h4 h5 h6 head header ' +
    'hgroup hr html i ins kbd li mark marquee nav ol optgroup option p picture pre q rp rt ruby s samp script section ' +
    'select small span strike strong style sub summary sup svg table tbody td textarea tfoot th thead title time tr tt ' +
    'u ul var video wbr').split(' '),
);

// Elements whose URL attribute bluemonday validates (sanitize.go linkable()
// crossed with the attribute switch inside sanitizeAttrs). `source` is not
// linkable there, so its src is not validated — kept.
const urlAttr: Record<string, string> = {
  a: 'href', area: 'href', base: 'href', link: 'href',
  blockquote: 'cite', del: 'cite', ins: 'cite', q: 'cite',
  audio: 'src', embed: 'src', iframe: 'src', img: 'src', script: 'src', track: 'src', video: 'src',
};

// bluemonday validURL with RequireParseableURLs + AllowRelativeURLs +
// schemes mailto/http/https. Go's url.Parse is approximated by the checks it
// fails on for realistic input.
export function validURL(raw: string): string | null {
  let u = raw.trim();
  if (/[ \t\n]/.test(u)) return null; // data: URIs are not allowed anyway
  if (/[\x00-\x1f\x7f]/.test(u)) return null; // url.Parse: invalid control character
  // A lone `%` fails Go's url.Parse, but in Go it never gets that far:
  // goldmark's URL escaping already turned it into `%25`. marked leaves it
  // as-is, so do goldmark's step here instead of rejecting.
  u = u.replace(/%(?![0-9a-fA-F]{2})/g, '%25');
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(u);
  if (m) {
    return ['mailto', 'http', 'https'].includes(m[1].toLowerCase()) ? u : null;
  }
  // url.Parse: "first path segment in URL cannot contain colon".
  const firstSeg = u.split(/[/?#]/, 1)[0];
  if (firstSeg.includes(':')) return null;
  return u === '' ? null : u;
}

function attrAllowed(policies: AttrPolicy[] | undefined, val: string): boolean {
  if (!policies) return false;
  return policies.some((re) => re === null || re.test(val));
}

// Marker for "strip this tag, keep its content" (bluemonday's behaviour for
// an element left without attributes). Applied via exclusiveFilter's
// 'excludeTag': renaming the tag in transformTags instead leaks the new name
// onto a later closing tag in sanitize-html's discard path.
const DROP = 'data-paste-drop-tag';

function filterTag(tagName: string, attribs: Record<string, string>) {
  if (!allowedElements.has(tagName)) return { tagName, attribs };
  const aps = elAttrs[tagName] ?? {};
  let clean: [string, string][] = [];
  for (const [k, v] of Object.entries(attribs)) {
    if (attrAllowed(aps[k], v) || attrAllowed(globalAttrs[k], v)) clean.push([k, v]);
  }
  const ua = urlAttr[tagName];
  if (ua && clean.length) {
    clean = clean.flatMap(([k, v]): [string, string][] => {
      if (k !== ua) return [[k, v]];
      const ok = validURL(v);
      return ok === null ? [] : [[k, ok]];
    });
    // RequireNoFollowOnLinks.
    if ((tagName === 'a' || tagName === 'area' || tagName === 'base' || tagName === 'link') && clean.some(([k]) => k === 'href')) {
      const rel = clean.find(([k]) => k === 'rel');
      if (rel) {
        if (!rel[1].includes('nofollow')) rel[1] += ' nofollow';
      } else clean.push(['rel', 'nofollow']);
    }
  }
  if (clean.length === 0 && !allowedWithoutAttrs.has(tagName)) return { tagName, attribs: { [DROP]: '' } };
  return { tagName, attribs: Object.fromEntries(clean) };
}

const sanitizeOptions: sanitizeHtml.IOptions = {
  allowedTags: [...allowedElements],
  // Attribute filtering is done by filterTag (value regexes need it);
  // sanitize-html's own name filter is disabled so it doesn't fight it.
  allowedAttributes: false,
  allowedSchemes: ['mailto', 'http', 'https'],
  allowedSchemesAppliedToAttributes: ['href', 'src', 'cite'],
  allowProtocolRelative: true,
  // bluemonday addDefaultSkipElementContent.
  nonTextTags: ['frame', 'frameset', 'iframe', 'noembed', 'noframes', 'noscript', 'nostyle', 'object', 'script', 'style', 'title'],
  disallowedTagsMode: 'discard',
  transformTags: { '*': (tagName, attribs) => filterTag(tagName, attribs) },
  exclusiveFilter: (frame) => (DROP in frame.attribs ? 'excludeTag' : false),
};

// ── Go x/net/html serialisation ────────────────────────────────────────
// bluemonday writes every token back through x/net/html Token.String(),
// which is what /api/preview and /api/pastes/{id}/rendered hand to clients,
// so the bytes matter. sanitize-html's output (entity-decoded, then
// re-escaped with only &amp; &lt; &gt; and &quot; in attributes; void tags
// written as `<x />`, empty attributes bare) is re-tokenised here and
// written the way Go does: text and attribute values through
// html.EscapeString's set (& ' < > " \r), every attribute as key="value",
// start tags without a self-closing slash (goldmark only emits start tags).
const goEscapes: Record<string, string> = { '&': '&amp;', "'": '&#39;', '<': '&lt;', '>': '&gt;', '"': '&#34;', '\r': '&#13;' };
const goEscape = (s: string) => s.replace(/[&'<>"\r]/g, (c) => goEscapes[c]);
const unescapeSH = (s: string) =>
  s.replace(/&(amp|lt|gt|quot);/g, (_m, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"' })[e]!);

const tokenRE = /<\/([a-zA-Z][a-zA-Z0-9-]*)>|<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s"'>/=]+(?:="[^"]*")?)*)\s*\/?>|[^<]+|</g;
const attrRE = /\s+([^\s"'>/=]+)(?:="([^"]*)")?/g;

export function goSerialize(html: string): string {
  let out = '';
  for (const m of html.matchAll(tokenRE)) {
    if (m[1] !== undefined) out += `</${m[1].toLowerCase()}>`;
    else if (m[2] !== undefined) {
      out += '<' + m[2].toLowerCase();
      for (const a of m[3].matchAll(attrRE)) out += ` ${a[1].toLowerCase()}="${goEscape(unescapeSH(a[2] ?? ''))}"`;
      out += '>';
    } else out += goEscape(unescapeSH(m[0]));
  }
  return out;
}

export function sanitize(html: string): string {
  return goSerialize(sanitizeHtml(html, sanitizeOptions));
}

// ── public API (Go names, camelCase) ──────────────────────────────────

/** render.Markdown: markdown → sanitised HTML, safe for {@html}. */
export function renderMarkdown(src: string): string {
  return sanitize(rewriteVideoImages(toHTML(src, null)));
}

/** render.MarkdownWithURLs */
export function markdownWithURLs(src: string, rewrite: Rewrite | null): string {
  return markdownWithURLsAndType(src, rewrite, null);
}

/** render.MarkdownWithURLsAndType */
export function markdownWithURLsAndType(src: string, rewrite: Rewrite | null, isVideo: ((url: string) => boolean) | null, liveCode?: (source: string) => string): string {
  if (!rewrite && !isVideo && !liveCode) return renderMarkdown(src);
  let html = rewriteVideoImages(toHTML(src, rewrite, liveCode));
  if (isVideo) html = rewriteVideoImagesByType(html, isVideo);
  return sanitize(html);
}

/**
 * render.MarkdownForPaste: `attachment://name` → /{pasteId}/files/{name}
 * (only when nameOk accepts the name), and <img> → <video> for attachments
 * whose stored content type is video/*. attachmentsByName null skips the
 * type check (extension-based detection still applies).
 */
export function markdownForPaste(
  src: string,
  pasteId: string,
  attachmentsByName: Record<string, string> | null,
  nameOk?: ((name: string) => boolean) | null,
  copies?: Record<string, VideoCopy> | null,
  liveCode?: (source: string) => string,
): string {
  const scheme = 'attachment://';
  const rewrite = (u: string) => {
    if (!u.startsWith(scheme)) return u;
    const name = u.slice(scheme.length);
    if (nameOk && !nameOk(name)) return u;
    return `/${pasteId}/files/${name}`;
  };
  if (attachmentsByName === null) return markdownWithURLsAndType(src, rewrite, null, liveCode);
  const prefix = `/${pasteId}/files/`;
  const isVideo = (u: string) => {
    if (!u.startsWith(prefix)) return false;
    let name = u.slice(prefix.length);
    const i = name.search(/[?#]/);
    if (i >= 0) name = name.slice(0, i);
    const ct = Object.prototype.hasOwnProperty.call(attachmentsByName, name) ? attachmentsByName[name] : undefined;
    return ct !== undefined && ct.startsWith('video/');
  };
  if (!copies || Object.keys(copies).length === 0) return markdownWithURLsAndType(src, rewrite, isVideo, liveCode);
  let html = rewriteVideoImages(toHTML(src, rewrite, liveCode));
  html = rewriteVideoImagesByType(html, isVideo);
  return sanitize(withCopies(html, prefix, copies));
}

/**
 * An H.264 copy of a video attachment (paste#9): `name` is the copy's attachment name, `type`
 * the original's content type with its codecs, when known.
 */
export interface VideoCopy {
  name: string;
  type?: string;
}

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/**
 * A video with an H.264 copy offers both, as <source>s: the original first, typed with its
 * codecs, so a browser that cannot decode it moves on to the copy. Without known codecs the
 * copy comes first (a bare video/mp4 type would be "maybe", then sound over a black picture).
 * Runs before sanitize, which allows <source src type>.
 */
function withCopies(html: string, prefix: string, copies: Record<string, VideoCopy>): string {
  return html.replace(/<video controls preload="metadata" src="([^"]+)"><\/video>/g, (m, url: string) => {
    if (!url.startsWith(prefix)) return m;
    const name = url.slice(prefix.length);
    const c = Object.prototype.hasOwnProperty.call(copies, name) ? copies[name] : undefined;
    if (!c) return m;
    const orig = c.type ? `<source src="${url}" type="${attr(c.type)}">` : '';
    const copy = `<source src="${prefix}${c.name}" type="video/mp4">`;
    return `<video controls preload="metadata">${orig}${copy}${c.type ? '' : `<source src="${url}">`}</video>`;
  });
}

/** The same parser and sanitizer as ordinary Markdown. Placeholders never contain user HTML. */
export function markdownLiveForPaste(src: string, pasteId: string, attachments: Record<string, string> = {}, copies: Record<string, VideoCopy> = {}): LivePart[] {
  const marker = 'paste-live-' + randomBytes(24).toString('hex');
  const sources: string[] = [];
  const html = markdownForPaste(src, pasteId, attachments, undefined, copies, source => {
    sources.push(source);
    return `<div>${marker}</div>`;
  });
  const chunks = html.split(`<div>${marker}</div>`);
  const parts: LivePart[] = [];
  chunks.forEach((html, i) => {
    parts.push({ html });
    if (i < sources.length) parts.push({ source: sources[i], block: i });
  });
  return parts;
}

export function liveDocuments(src: string): string[] {
  return markdownLiveForPaste(src, '').flatMap(p => 'source' in p ? [p.source] : []);
}
