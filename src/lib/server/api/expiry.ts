// Go: internal/api/expiry.go. Durations are returned in milliseconds (a Go
// time.Duration is nanoseconds; sub-millisecond values stay fractional so
// `expiry > 0` behaves as in Go).

const HOUR_MS = 3_600_000;

export const EXPIRY_ERROR = 'invalid expiry; use 1h, 1d, 7d, 30d, or permanent';

/**
 * When an API or MCP create names no expiry (operator 2026-10-09, paste#11): 90 days. The web
 * form always sends its own choice (30 days preselected), and `permanent` is still accepted.
 */
export const DEFAULT_EXPIRY_MS = 90 * 24 * HOUR_MS;

/** parseExpiry for a create: an absent or empty value is DEFAULT_EXPIRY_MS, not permanent. */
export function createExpiry(input: string | null | undefined): number {
  return (input ?? '').trim() === '' ? DEFAULT_EXPIRY_MS : parseExpiry(input!);
}

/**
 * ParseExpiry maps the small set of allowed expiry values to a duration.
 * Empty / "permanent" / "never" / "0" return zero (no expiry). Accepts the
 * canonical short forms ("1h", "1d", "7d", "30d") and any positive value Go's
 * time.ParseDuration handles ("30m", "1h30m", ...).
 */
export function parseExpiry(input: string): number {
  const s = input.toLowerCase().trim();
  switch (s) {
    case '': case 'permanent': case 'never': case '0': return 0;
    case '1h': return HOUR_MS;
    case '1d': return 24 * HOUR_MS;
    case '7d': return 7 * 24 * HOUR_MS;
    case '30d': return 30 * 24 * HOUR_MS;
    case '90d': return 90 * 24 * HOUR_MS;
  }
  const ns = parseDurationNs(s);
  if (ns !== null && ns > 0n) return Number(ns) / 1e6;
  throw new Error(EXPIRY_ERROR);
}

const UNITS: Record<string, bigint> = {
  ns: 1n, us: 1_000n, 'µs': 1_000n, 'μs': 1_000n, ms: 1_000_000n,
  s: 1_000_000_000n, m: 60_000_000_000n, h: 3_600_000_000_000n,
};
const MAX = 1n << 63n;

/** Port of Go time.ParseDuration; returns nanoseconds or null on error. */
export function parseDurationNs(orig: string): bigint | null {
  let s = orig;
  let d = 0n;
  let neg = false;
  if (s !== '' && (s[0] === '-' || s[0] === '+')) { neg = s[0] === '-'; s = s.slice(1); }
  if (s === '0') return 0n;
  if (s === '') return null;
  const isDigit = (c: string) => c >= '0' && c <= '9';
  while (s !== '') {
    if (!(s[0] === '.' || isDigit(s[0]))) return null;
    // leadingInt
    let i = 0;
    let v = 0n;
    for (; i < s.length && isDigit(s[i]); i++) {
      if (v > (MAX - 1n) / 10n) return null;
      v = v * 10n + BigInt(s.charCodeAt(i) - 48);
      if (v > MAX) return null;
    }
    const pre = i > 0;
    s = s.slice(i);
    // leadingFraction
    let post = false;
    let f = 0n;
    let scale = 1;
    if (s !== '' && s[0] === '.') {
      s = s.slice(1);
      let j = 0;
      let overflow = false;
      for (; j < s.length && isDigit(s[j]); j++) {
        if (overflow) continue;
        if (f > (MAX - 1n) / 10n) { overflow = true; continue; }
        const y = f * 10n + BigInt(s.charCodeAt(j) - 48);
        if (y > MAX) { overflow = true; continue; }
        f = y;
        scale *= 10;
      }
      post = j > 0;
      s = s.slice(j);
    }
    if (!pre && !post) return null;
    let k = 0;
    for (; k < s.length; k++) { const c = s[k]; if (c === '.' || isDigit(c)) break; }
    if (k === 0) return null;
    const u = s.slice(0, k);
    s = s.slice(k);
    const unit = UNITS[u];
    if (unit === undefined) return null;
    if (v > MAX / unit) return null;
    v *= unit;
    if (f > 0n) {
      v += BigInt(Math.trunc(Number(f) * (Number(unit) / scale)));
      if (v > MAX) return null;
    }
    d += v;
    if (d > MAX) return null;
  }
  if (neg) return -d;
  if (d > MAX - 1n) return null;
  return d;
}
