// View helpers shared by the page loads and components
// (Go: internal/web/format.go, toc.go, and the small pure helpers in web.go).
// No server imports: components use some of these on both sides.

// ── format.go funcMap ─────────────────────────────────────────────────

/** Template func shortHash: first 12 chars. */
export function shortHash(h: string): string {
  return h.length <= 12 ? h : h.slice(0, 12);
}

/** Template func initials: up to two uppercase letters (digits only before any letter), "?" fallback. */
export function initials(s: string): string {
  const out: string[] = [];
  let seenAlpha = false;
  for (let ch of s) {
    if (ch >= 'a' && ch <= 'z') ch = ch.toUpperCase();
    if (ch >= 'A' && ch <= 'Z') {
      out.push(ch);
      seenAlpha = true;
      if (out.length === 2) break;
    } else if (ch >= '0' && ch <= '9' && !seenAlpha && out.length < 2) {
      out.push(ch);
    }
  }
  return out.length === 0 ? '?' : out.join('');
}

/** Go fmt "%.1f": exact-value rounding, ties to even. */
function fixed1(v: number): string {
  const t = v * 10;
  if (t - Math.floor(t) === 0.5) {
    const lo = Math.floor(t);
    return ((lo % 2 === 0 ? lo : lo + 1) / 10).toFixed(1);
  }
  return v.toFixed(1);
}

/** humanBytes: 1024-based, "%d B" below 1 KiB, else "%.1f KiB|MiB|…". */
export function humanBytes(n: number): string {
  const unit = 1024;
  if (n < unit) return `${n} B`;
  let div = unit;
  let exp = 0;
  for (let x = Math.trunc(n / unit); x >= unit; x = Math.trunc(x / unit)) {
    div *= unit;
    exp++;
  }
  return `${fixed1(n / div)} ${'KMGTPE'[exp]}iB`;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** humanAge(d) with d in milliseconds. */
export function humanAge(ms: number): string {
  if (ms < MIN) return 'just now';
  if (ms < HOUR) return `${Math.trunc(ms / MIN)}m`;
  if (ms < DAY) return `${Math.trunc(ms / HOUR)}h`;
  if (ms < 30 * DAY) return `${Math.trunc(ms / DAY)}d`;
  return `${Math.trunc(ms / (30 * DAY))}mo`;
}

/** humanExpires: "never" | "expired" | "in <age>". */
export function humanExpires(t: Date | null, now: number = Date.now()): string {
  if (!t) return 'never';
  const d = t.getTime() - now;
  if (d <= 0) return 'expired';
  const a = humanAge(d);
  return a === 'just now' ? 'in under a minute' : 'in ' + a;
}

/**
 * publicHost: host[:port] of the configured PUBLIC_URL (Go url.Parse →
 * u.Host), falling back to the input minus an http(s):// prefix.
 */
export function publicHost(rawURL: string): string {
  const m = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]*)/.exec(rawURL);
  let host = m ? m[1] : '';
  const at = host.lastIndexOf('@');
  if (at >= 0) host = host.slice(at + 1);
  if (!host) return rawURL.replace(/^https:\/\//, '').replace(/^http:\/\//, '');
  return host;
}

/** Go filepath.Ext. */
function ext(p: string): string {
  for (let i = p.length - 1; i >= 0 && p[i] !== '/'; i--) if (p[i] === '.') return p.slice(i);
  return '';
}

/** downloadExt: filename extension, else ".md" for markdown hints, else ".<language>". */
export function downloadExt(p: { filename: string; language: string } | null): string {
  if (!p) return '';
  if (p.filename) {
    const e = ext(p.filename);
    if (e) return e;
  }
  const lang = p.language.toLowerCase();
  if (lang === '') return '';
  if (lang === 'md' || lang === 'markdown' || lang === 'gfm') return '.md';
  return '.' + lang;
}

/** countLines: like `wc -l`, but a trailing partial line counts. */
export function countLines(body: Uint8Array): number {
  if (body.length === 0) return 0;
  let n = 0;
  for (const b of body) if (b === 0x0a) n++;
  if (body[body.length - 1] !== 0x0a) n++;
  return n;
}

/** readingTime: "" for short bodies, else "<n> min read" at ~220 wpm. */
export function readingTime(body: Uint8Array): string {
  if (body.length < 200) return '';
  const text = new TextDecoder().decode(body);
  const words = text.split(/\s+/u).filter((w) => w !== '').length;
  if (words < 100) return '';
  const mins = Math.max(1, Math.trunc(words / 220));
  return `${mins} min read`;
}

// ── Go time layouts used by the templates (rendered in UTC) ───────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const p2 = (n: number) => String(n).padStart(2, '0');

/** "Jan 2 2006" */
export const fmtDate = (d: Date) => `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${d.getUTCFullYear()}`;
/** "Jan 2" */
export const fmtMonthDay = (d: Date) => `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
/** "Jan 2, 15:04" */
export const fmtMonthDayTime = (d: Date) => `${fmtMonthDay(d)}, ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
/** "2006-01-02 15:04 UTC" (the "UTC" is literal in the Go layout) */
export const fmtStamp = (d: Date) =>
  `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())} UTC`;

// ── toc.go ─────────────────────────────────────────────────────────────

export interface TocItem {
  id: string;
  title: string;
}

const h2RE = /<h2\b([^>]*)>([\s\S]*?)<\/h2>/gi;
const idAttrRE = /\bid="([^"]+)"/i;
const tagRE = /<[^>]+>/g;

/** extractTOC: H2 anchors from sanitised HTML; null when fewer than two. */
export function extractTOC(rendered: string): TocItem[] | null {
  if (rendered === '') return null;
  const items: TocItem[] = [];
  for (const m of rendered.matchAll(h2RE)) {
    const idm = idAttrRE.exec(m[1]);
    if (!idm) continue;
    const title = decodeBasicEntities(m[2].replace(tagRE, '').trim());
    if (title === '') continue;
    items.push({ id: idm[1], title });
  }
  return items.length < 2 ? null : items;
}

const entities: Record<string, string> = {
  '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#34;': '"', '&#39;': "'", '&apos;': "'",
};

/** decodeBasicEntities: single left-to-right pass like strings.NewReplacer. */
export function decodeBasicEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&amp;|&lt;|&gt;|&quot;|&#34;|&#39;|&apos;/g, (e) => entities[e]);
}

// ── web.go helpers ────────────────────────────────────────────────────

/** searchSuggestions: up to four distinct words of a zero-hit query. */
export function searchSuggestions(q: string): string[] {
  const parts = q.replaceAll('"', '').split(/\s+/u).filter((s) => s !== '');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of parts) {
    const s = raw.trim();
    if (!(s === '' || s === q || seen.has(s))) {
      seen.add(s);
      out.push(s);
    }
    if (out.length >= 4) break;
  }
  return out;
}

/** agentDisplayName: "untitled" for a blank token name. */
export function agentDisplayName(name: string): string {
  return name.trim() === '' ? 'untitled' : name;
}

/** agentSlug: URL-safe name + "-" + first 6 hash chars, or "t-" + first 8 hash chars. */
export function agentSlug(name: string, hash: string): string {
  let clean = '';
  for (const ch of name) {
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '-' || ch === '.' || ch === '_') clean += ch;
    else if (ch >= 'A' && ch <= 'Z') clean += ch.toLowerCase();
    else if (ch === ' ') clean += '-';
  }
  clean = clean.replace(/^[-._]+|[-._]+$/g, '');
  if (clean === '') return 't-' + (hash.length > 8 ? hash.slice(0, 8) : hash);
  return clean + '-' + (hash.length > 6 ? hash.slice(0, 6) : hash);
}

/** "<age> ago", or "just now" (never "just now ago"). */
export function ago(ms: number): string {
  const a = humanAge(ms);
  return a === 'just now' ? a : a + ' ago';
}

/** lastUsedHuman: "never used" | "<age> ago" | "just now". */
export function lastUsedHuman(t: Date | null, now: number = Date.now()): string {
  if (!t) return 'never used';
  return ago(now - t.getTime());
}

/** net/http StatusText for the codes the pages produce. */
export function statusText(code: number): string {
  const m: Record<number, string> = {
    400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed',
    410: 'Gone', 413: 'Request Entity Too Large', 500: 'Internal Server Error', 503: 'Service Unavailable',
  };
  return m[code] ?? '';
}

const enPlural = new Intl.PluralRules('en');

/** Pick singular or plural English noun form via Intl.PluralRules. */
export function pluralize(count: number, one: string, other: string): string {
  return enPlural.select(count) === 'one' ? one : other;
}
