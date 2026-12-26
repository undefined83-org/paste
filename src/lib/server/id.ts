// Short random alphanumeric identifiers for pastes and validation of
// user-supplied custom slugs (Go: internal/id/id.go).
import { randomBytes } from 'node:crypto';

export const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

/** Default paste ID length. */
export const ID_LENGTH = 8;

/**
 * Returns a cryptographically random ID of length n drawn from the URL-safe
 * alphanumeric alphabet. Same mapping as Go: byte % 62 (the modulo bias is
 * kept deliberately so both implementations draw from the same distribution).
 */
export function newId(n: number = ID_LENGTH): string {
  if (!Number.isInteger(n) || n <= 0) throw new Error('id: length must be positive');
  const buf = randomBytes(n);
  let out = '';
  for (const b of buf) out += ALPHABET[b % ALPHABET.length];
  return out;
}

/** Longer random token for API auth. */
export function newToken(): string {
  return newId(40);
}

export const SLUG_MIN_LEN = 3;
export const SLUG_MAX_LEN = 40;

// Paths the router resolves to other handlers. Lowercase; matching is
// case-insensitive.
const reservedSlugs = new Set<string>([
  // Static page routes.
  '', 'new', 'mine', 'pastes', 'account', 'agents', 'moderate', 'openmode', 'search', 'static', 'login', 'logout', 'codecs', 'convert', 'observatory',
  // API and health namespaces.
  'api', 'mcp', 'auth', 'healthz', 'readyz',
  // Conventional names a host might want to keep free.
  '.well-known', 'robots.txt', 'favicon.ico', 'sitemap.xml', 'llms.txt',
]);

/** Reports whether s collides with a server-owned path. */
export function isReservedSlug(s: string): boolean {
  return reservedSlugs.has(goToLower(s));
}

// Go's strings.ToLower lowercases Unicode too; JS toLowerCase matches it for
// every reserved entry (all ASCII), which is all that matters here.
function goToLower(s: string): string {
  return s.toLowerCase();
}

/** Go's %q for a string: double-quoted with Go escapes. */
function quoteGo(s: string): string {
  return JSON.stringify(s);
}

/** Go's %q for a byte (rune literal), e.g. ' ' -> "' '", '_' -> "'_'". */
function quoteRune(code: number): string {
  switch (code) {
    case 0x07: return "'\\a'";
    case 0x08: return "'\\b'";
    case 0x0c: return "'\\f'";
    case 0x0a: return "'\\n'";
    case 0x0d: return "'\\r'";
    case 0x09: return "'\\t'";
    case 0x0b: return "'\\v'";
    case 0x5c: return "'\\\\'";
    case 0x27: return "'\\''";
  }
  if (code < 0x20 || code === 0x7f) return `'\\x${code.toString(16).padStart(2, '0')}'`;
  if (code < 0x80) return `'${String.fromCharCode(code)}'`;
  // Go formats the byte value as a rune (Latin-1 code point).
  return `'${String.fromCharCode(code)}'`;
}

/**
 * Checks a custom slug against the format rules and the reserved-path list.
 * Returns null on success or an Error with the user-facing message.
 *
 * Length is measured in UTF-8 bytes and characters are inspected byte by
 * byte, exactly like Go.
 */
export function validateSlug(s: string): Error | null {
  const b = Buffer.from(s, 'utf8');
  if (b.length < SLUG_MIN_LEN || b.length > SLUG_MAX_LEN) {
    return new Error(`slug must be ${SLUG_MIN_LEN}–${SLUG_MAX_LEN} characters`);
  }
  if (isReservedSlug(s)) return new Error(`slug ${quoteGo(s)} is reserved`);
  if (b[0] === 0x2d || b[b.length - 1] === 0x2d) {
    return new Error('slug must not start or end with a hyphen');
  }
  let allDigits = true;
  for (let i = 0; i < b.length; i++) {
    const c = b[i];
    if (c >= 0x61 && c <= 0x7a) {
      allDigits = false;
    } else if (c >= 0x30 && c <= 0x39) {
      // allowed
    } else if (c === 0x2d) {
      if (i + 1 < b.length && b[i + 1] === 0x2d) {
        return new Error('slug must not contain consecutive hyphens');
      }
      allDigits = false;
    } else {
      return new Error(`slug must contain only lowercase letters, digits, and hyphens (got ${quoteRune(c)})`);
    }
  }
  if (allDigits) return new Error('slug must contain at least one letter or hyphen');
  return null;
}
