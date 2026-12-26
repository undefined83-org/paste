// Go-compatible JSON string unquoting and struct unmarshaling for MCP.
import { isUtf8 } from 'node:buffer';
import { checkValid, isDigit, skipSpace, skipString, skipValue } from './gojson-scanner';

/** Size of the valid UTF-8 sequence at buf[i], or 0 if invalid (Go's RuneError,1). */
export function utf8SeqLen(buf: Uint8Array, i: number, end: number): number {
  const c0 = buf[i];
  if (c0 < 0x80) return 1;
  const cont = (k: number) => k < end && (buf[k] & 0xc0) === 0x80;
  if (c0 >= 0xc2 && c0 <= 0xdf) return cont(i + 1) ? 2 : 0;
  if (c0 >= 0xe0 && c0 <= 0xef) {
    if (i + 1 >= end) return 0;
    const c1 = buf[i + 1];
    const lo = c0 === 0xe0 ? 0xa0 : 0x80;
    const hi = c0 === 0xed ? 0x9f : 0xbf;
    if (c1 < lo || c1 > hi) return 0;
    return cont(i + 2) ? 3 : 0;
  }
  if (c0 >= 0xf0 && c0 <= 0xf4) {
    if (i + 1 >= end) return 0;
    const c1 = buf[i + 1];
    const lo = c0 === 0xf0 ? 0x90 : 0x80;
    const hi = c0 === 0xf4 ? 0x8f : 0xbf;
    if (c1 < lo || c1 > hi) return 0;
    return cont(i + 2) && cont(i + 3) ? 4 : 0;
  }
  return 0;
}

const REPLACEMENT = Buffer.from([0xef, 0xbf, 0xbd]);

/** Append src[start,end) to out, replacing each invalid UTF-8 byte with U+FFFD like Go. */
function pushFixedUtf8(out: Buffer[], src: Buffer, start: number, end: number) {
  if (start >= end) return;
  const seg = src.subarray(start, end);
  if (isUtf8(seg)) { out.push(seg); return; }
  let run = start;
  let i = start;
  while (i < end) {
    const n = utf8SeqLen(src, i, end);
    if (n === 0) {
      if (run < i) out.push(src.subarray(run, i));
      out.push(REPLACEMENT);
      i++;
      run = i;
    } else {
      i += n;
    }
  }
  if (run < end) out.push(src.subarray(run, end));
}

function getu4(buf: Uint8Array, i: number, end: number): number {
  if (i + 6 > end || buf[i] !== 0x5c || buf[i + 1] !== 0x75) return -1;
  let r = 0;
  for (let k = i + 2; k < i + 6; k++) {
    const c = buf[k];
    let v: number;
    if (c >= 0x30 && c <= 0x39) v = c - 0x30;
    else if (c >= 0x61 && c <= 0x66) v = c - 0x61 + 10;
    else if (c >= 0x41 && c <= 0x46) v = c - 0x41 + 10;
    else return -1;
    r = r * 16 + v;
  }
  return r;
}

/**
 * Go's unquoteBytes for the (validated) string literal buf[start,end)
 * including its quotes. Returns the UTF-8 bytes; zero-copy when possible.
 */
export function unquote(buf: Buffer, start: number, end: number): Buffer {
  const s = start + 1;
  const e = end - 1;
  const inner = buf.subarray(s, e);
  if (inner.indexOf(0x5c) < 0 && isUtf8(inner)) return inner;
  const out: Buffer[] = [];
  let r = s;
  while (r < e) {
    const rel = inner.indexOf(0x5c, r - s);
    const bs = rel < 0 ? e : s + rel;
    pushFixedUtf8(out, buf, r, bs);
    r = bs;
    if (r >= e) break;
    // Escape (validated by the scanner).
    const c = buf[r + 1];
    switch (c) {
      case 0x22: case 0x5c: case 0x2f: case 0x27: out.push(Buffer.from([c])); r += 2; break;
      case 0x62: out.push(Buffer.from([0x08])); r += 2; break;
      case 0x66: out.push(Buffer.from([0x0c])); r += 2; break;
      case 0x6e: out.push(Buffer.from([0x0a])); r += 2; break;
      case 0x72: out.push(Buffer.from([0x0d])); r += 2; break;
      case 0x74: out.push(Buffer.from([0x09])); r += 2; break;
      case 0x75: {
        let rr = getu4(buf, r, e);
        r += 6;
        if (rr >= 0xd800 && rr < 0xe000) {
          const rr1 = getu4(buf, r, e);
          if (rr < 0xdc00 && rr1 >= 0xdc00 && rr1 < 0xe000) {
            const cp = ((rr - 0xd800) << 10) + (rr1 - 0xdc00) + 0x10000;
            out.push(Buffer.from(String.fromCodePoint(cp), 'utf8'));
            r += 6;
            break;
          }
          rr = 0xfffd;
        }
        out.push(Buffer.from(String.fromCodePoint(rr), 'utf8'));
        break;
      }
      default:
        r += 2;
    }
  }
  return out.length === 1 ? out[0] : Buffer.concat(out);
}

// ---------------------------------------------------------------- struct decoding

export type FieldKind = 'string' | 'int' | 'bool' | 'raw';

export interface StructSpec {
  /** reflect.Type.Name(), e.g. "uploadTextArgs" ("" for anonymous structs). */
  name: string;
  /** reflect.Type.String(), e.g. "mcp.uploadTextArgs". */
  typeString: string;
  fields: Record<string, FieldKind>;
}

/** Decoded values: string → Buffer (UTF-8), int → number, bool → boolean, raw → Buffer of the JSON bytes. */
export type Decoded = Record<string, Buffer | number | boolean | undefined>;

function valueKind(c: number): string {
  if (c === 0x22) return 'string';
  if (c === 0x7b) return 'object';
  if (c === 0x5b) return 'array';
  if (c === 0x74 || c === 0x66) return 'bool';
  return 'number';
}

const goTypeName: Record<FieldKind, string> = { string: 'string', int: 'int', bool: 'bool', raw: 'json.RawMessage' };

/** Go's foldName for keys matched against ASCII field names. */
function foldKey(k: string): string {
  let out = '';
  for (const ch of k) {
    const c = ch.charCodeAt(0);
    if (ch === '\u017f') out += 'S';
    else if (ch === '\u212a') out += 'K';
    else if (c >= 0x61 && c <= 0x7a) out += String.fromCharCode(c - 32);
    else out += ch;
  }
  return out;
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

class DecodeState {
  firstError: string | null = null;
  save(msg: string) {
    if (this.firstError === null) this.firstError = msg;
  }
}

function typeErr(value: string, spec: StructSpec | null, field: string | null, type: string): string {
  if (spec && field !== null) {
    return `json: cannot unmarshal ${value} into Go struct field ${spec.name}.${field} of type ${type}`;
  }
  return `json: cannot unmarshal ${value} into Go value of type ${type}`;
}

/** Decode the validated value at buf[i] into a struct per spec. Returns end index. */
function decodeStructAt(buf: Buffer, i: number, spec: StructSpec, out: Decoded, d: DecodeState): number {
  const c = buf[i];
  if (c === 0x6e) return i + 4; // null: no-op
  if (c !== 0x7b) {
    d.save(typeErr(valueKind(c), null, null, spec.typeString));
    return skipValue(buf, i);
  }
  const exact = new Map<string, string>();
  const folded = new Map<string, string>();
  for (const f of Object.keys(spec.fields)) {
    exact.set(f, f);
    if (!folded.has(foldKey(f))) folded.set(foldKey(f), f);
  }
  let j = skipSpace(buf, i + 1);
  if (buf[j] === 0x7d) return j + 1;
  for (;;) {
    const ke = skipString(buf, j);
    const key = unquote(buf, j, ke).toString('utf8');
    j = skipSpace(buf, ke);
    j = skipSpace(buf, j + 1); // ':'
    const field = exact.get(key) ?? folded.get(foldKey(key));
    const ve = skipValue(buf, j);
    if (field !== undefined) {
      const kind = spec.fields[field];
      const vc = buf[j];
      if (kind === 'raw') {
        out[field] = buf.subarray(j, ve);
      } else if (vc === 0x6e) {
        // null: leaves the field unchanged
      } else if (kind === 'string') {
        if (vc === 0x22) out[field] = unquote(buf, j, ve);
        else if (vc === 0x7b || vc === 0x5b) d.save(typeErr(valueKind(vc), spec, field, 'string'));
        else d.save(typeErr(valueKind(vc), spec, field, 'string'));
      } else if (kind === 'bool') {
        if (vc === 0x74) out[field] = true;
        else if (vc === 0x66) out[field] = false;
        else d.save(typeErr(valueKind(vc), spec, field, 'bool'));
      } else {
        // int
        if (vc === 0x2d || isDigit(vc)) {
          const lit = buf.toString('latin1', j, ve);
          let ok = /^-?\d+$/.test(lit);
          let n = 0n;
          if (ok) {
            n = BigInt(lit);
            ok = n >= INT64_MIN && n <= INT64_MAX;
          }
          if (ok) out[field] = Number(n);
          else d.save(typeErr('number ' + lit, spec, field, 'int'));
        } else {
          d.save(typeErr(valueKind(vc), spec, field, goTypeName[kind]));
        }
      }
    }
    j = skipSpace(buf, ve);
    if (buf[j] === 0x2c) { j = skipSpace(buf, j + 1); continue; }
    return j + 1; // '}'
  }
}

/**
 * json.Unmarshal(raw, &struct). raw === null/empty behaves like Go's nil
 * RawMessage ("unexpected end of JSON input"). Pass validated=true when raw
 * is a sub-slice of an already-validated document (skips the second scan).
 */
export function unmarshalStruct(raw: Buffer | null | undefined, spec: StructSpec, validated = false):
  { value: Decoded; error: string | null } {
  const value: Decoded = {};
  if (!raw || raw.length === 0) return { value, error: 'unexpected end of JSON input' };
  if (!validated) {
    const err = checkValid(raw);
    if (err !== null) return { value, error: err };
  }
  const d = new DecodeState();
  decodeStructAt(raw, skipSpace(raw, 0), spec, value, d);
  return { value, error: d.firstError };
}

/** json.Unmarshal(raw, &[]struct) for a validated array body. */
export function unmarshalStructArray(raw: Buffer, spec: StructSpec): { value: Decoded[]; error: string | null } {
  const d = new DecodeState();
  const items: Decoded[] = [];
  let j = skipSpace(raw, 0);
  // raw[j] === '['
  j = skipSpace(raw, j + 1);
  if (raw[j] === 0x5d) return { value: items, error: null };
  for (;;) {
    const v: Decoded = {};
    const ve = decodeStructAt(raw, j, spec, v, d);
    items.push(v);
    j = skipSpace(raw, ve);
    if (raw[j] === 0x2c) { j = skipSpace(raw, j + 1); continue; }
    break;
  }
  return { value: items, error: d.firstError };
}
