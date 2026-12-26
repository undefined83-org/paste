// Go-compatible JSON marshaling and string escaping for MCP.
import { isUtf8 } from 'node:buffer';
import { isSpace, skipString } from './gojson-scanner';
import { utf8SeqLen } from './gojson-unmarshal';

// ---------------------------------------------------------------- encoding

/** A json.RawMessage: emitted compacted and HTML-escaped, like Go. */
export class RawJSON {
  constructor(readonly bytes: Buffer) {}
}

/** A Go string holding arbitrary bytes (e.g. blob content); invalid UTF-8 becomes \ufffd per byte. */
export class GoBytes {
  constructor(readonly bytes: Buffer) {}
}

const HEX = '0123456789abcdef';

function escapeCodeUnit(c: number): string {
  switch (c) {
    case 0x22: return '\\"';
    case 0x5c: return '\\\\';
    case 0x08: return '\\b';
    case 0x0c: return '\\f';
    case 0x0a: return '\\n';
    case 0x0d: return '\\r';
    case 0x09: return '\\t';
  }
  return '\\u' + HEX[(c >> 12) & 15] + HEX[(c >> 8) & 15] + HEX[(c >> 4) & 15] + HEX[c & 15];
}

// Control chars, quote, backslash, HTML-sensitive chars, U+2028/2029 and
// lone surrogates (which Go, holding UTF-8, would emit as \ufffd).
const NEEDS_ESCAPE = /[\u0000-\u001f"\\<>&\u2028\u2029]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

export function encodeString(s: string): string {
  return '"' + s.replace(NEEDS_ESCAPE, (m) => {
    const c = m.charCodeAt(0);
    if (c >= 0xd800 && c <= 0xdfff) return '\\ufffd';
    return escapeCodeUnit(c);
  }) + '"';
}

function encodeGoBytes(b: Buffer): string {
  if (isUtf8(b)) return encodeString(b.toString('utf8'));
  let out = '"';
  let i = 0;
  let run = 0;
  const flush = (to: number) => {
    if (run < to) out += encodeString(b.toString('utf8', run, to)).slice(1, -1);
  };
  while (i < b.length) {
    const n = utf8SeqLen(b, i, b.length);
    if (n === 0) {
      flush(i);
      out += '\\ufffd';
      i++;
      run = i;
    } else {
      i += n;
    }
  }
  flush(b.length);
  return out + '"';
}

/** Go's compact(dst, src, escapeHTML=true) for a valid JSON document. */
function compactRaw(b: Buffer): string {
  const parts: string[] = [];
  let i = 0;
  const n = b.length;
  while (i < n) {
    const c = b[i];
    if (isSpace(c)) { i++; continue; }
    if (c === 0x22) {
      const e = skipString(b, i);
      // Go copies raw bytes verbatim; invalid UTF-8 inside an echoed id
      // is not representable in a JS string and is replaced here.
      const s = b.toString('utf8', i, e);
      parts.push(s.replace(/[<>&\u2028\u2029]/g, (m) => escapeCodeUnit(m.charCodeAt(0))));
      i = e;
      continue;
    }
    let j = i;
    while (j < n && !isSpace(b[j]) && b[j] !== 0x22) j++;
    parts.push(b.toString('latin1', i, j));
    i = j;
  }
  return parts.join('');
}

/**
 * Go json.Marshal semantics for the shapes the MCP server emits:
 * plain objects are Go maps (keys sorted), Map instances are Go structs
 * (insertion order), arrays, strings, integers, booleans, null.
 */
export function goMarshal(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'string') return encodeString(v);
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return String(v);
    return JSON.stringify(v);
  }
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (v instanceof RawJSON) return compactRaw(v.bytes);
  if (v instanceof GoBytes) return encodeGoBytes(v.bytes);
  if (Array.isArray(v)) return '[' + v.map(goMarshal).join(',') + ']';
  if (v instanceof Map) {
    const parts: string[] = [];
    for (const [k, val] of v) parts.push(encodeString(String(k)) + ':' + goMarshal(val));
    return '{' + parts.join(',') + '}';
  }
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined);
  keys.sort((a, b) => (Buffer.compare(Buffer.from(a), Buffer.from(b))));
  return '{' + keys.map((k) => encodeString(k) + ':' + goMarshal(obj[k])).join(',') + '}';
}
