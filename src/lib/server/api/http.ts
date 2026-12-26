// Wire helpers that reproduce what Go's net/http + encoding/json put on the
// wire for internal/api: writeJSON/writeError bodies (json.Encoder output:
// HTML-escaped, trailing newline), http.Error / http.NotFound text bodies,
// RFC3339 timestamps, MaxBytesReader limits, json.Decoder semantics and
// error messages.

import type { z } from 'zod';
import { goFieldType, type GoFieldType } from '#lib/api/go-json.ts';

/** Go json.Encoder.Encode: escapes <, >, &, U+2028, U+2029 and appends "\n". */
export function goJSON(v: unknown): string {
  return (
    JSON.stringify(v).replace(/[<>&\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '\n'
  );
}

/** Go api.writeJSON. Callers build objects in Go field order (maps: sorted keys). */
export function writeJSON(status: number, v: unknown, headers: Record<string, string> = {}): Response {
  return new Response(goJSON(v), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

/** Go api.writeError: {"error": msg}. */
export function writeError(status: number, msg: string, headers: Record<string, string> = {}): Response {
  return writeJSON(status, { error: msg }, headers);
}

/** Go http.Error. */
export function httpError(msg: string, status: number): Response {
  const body = msg + '\n';
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      // Go's server adds Content-Length to small, unflushed responses.
      'Content-Length': String(Buffer.byteLength(body, 'utf8')),
    },
  });
}

/** Go http.NotFound. */
export const httpNotFound = () => httpError('404 page not found', 404);

/**
 * Empty-bodied status reply (Go w.WriteHeader(code) with no write). Go's
 * server then sends "Content-Length: 0" unless the status forbids a body
 * (1xx/204/304) or the request was HEAD.
 */
export function status(code: number, headers: Record<string, string> = {}, method = 'GET'): Response {
  const h: Record<string, string> = { ...headers };
  if (code !== 204 && code !== 304 && code >= 200 && method !== 'HEAD') h['Content-Length'] = '0';
  return new Response(null, { status: code, headers: h });
}

/**
 * chi's 405 for a path that exists under other methods: one Allow per
 * registered method, empty body. Route files export this as `fallback`
 * (and as HEAD for GET-only routes, since chi does not map HEAD to GET).
 */
export function methodNotAllowed(...methods: string[]): () => Response {
  return () => {
    const h = new Headers();
    for (const m of methods) h.append('Allow', m);
    return new Response(null, { status: 405, headers: h });
  };
}

/**
 * A header value as Go's server writes it: raw UTF-8 bytes (Node writes a
 * latin1 JS string byte-for-byte), CR/LF turned into spaces
 * (headerNewlineToSpace), NUL dropped (undici would otherwise throw).
 */
export function rawHeaderValue(s: string): string {
  return Buffer.from(s.replace(/[\r\n]/g, ' ').replace(/\0/g, ''), 'utf8').toString('latin1');
}

/** Go t.UTC().Format(time.RFC3339) — whole seconds, "Z" suffix. */
export function rfc3339(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// ---- bodies -----------------------------------------------------------

export class BodyTooLargeError extends Error {
  constructor() {
    super('http: request body too large');
  }
}

/**
 * Read the request body, failing like http.MaxBytesReader once more than
 * `limit` bytes arrive. Go's server also wrapped every body in
 * middleware.RequestSize(cfg.MaxBody); pass the smaller of the two.
 */
export async function readBody(request: Request, limit: number): Promise<Buffer> {
  if (!request.body) return Buffer.alloc(0);
  // With a trustworthy Content-Length, read straight into one buffer so a
  // large body costs one copy, not chunks + concat.
  const cl = Number(request.headers.get('content-length') ?? NaN);
  let pre: Buffer | null = Number.isSafeInteger(cl) && cl >= 0 && cl <= limit ? Buffer.allocUnsafe(cl) : null;
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > limit) {
      await reader.cancel().catch(() => { /* stream already closed or errored */ });
      throw new BodyTooLargeError();
    }
    if (pre && total + value.byteLength <= pre.length) {
      pre.set(value, total);
    } else {
      if (pre) { chunks.push(pre.subarray(0, total)); pre = null; }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    total += value.byteLength;
  }
  if (pre) return total === pre.length ? pre : pre.subarray(0, total);
  return Buffer.concat(chunks);
}

/** mime.ParseMediaType's media type (lowercased), or '' when unparsable. */
export function mediaType(ct: string | null): string {
  if (!ct) return '';
  const main = ct.split(';')[0].trim().toLowerCase();
  // Go accepts a bare token or token/token; anything else is an error → "".
  return /^[!#$%&'*+\-.^_`|~0-9a-z]+(\/[!#$%&'*+\-.^_`|~0-9a-z]+)?$/.test(main) ? main : '';
}

// ---- json.Decoder ------------------------------------------------------

export type FieldType = GoFieldType;

export interface GoStruct {
  /** Struct name as Go prints it in field errors, e.g. "createReq". */
  name: string;
  /** Package-qualified name for top-level type errors, e.g. "api.createReq". */
  qualified: string;
  /** JSON tag name → Go type, in struct field order. */
  fields: Record<string, FieldType>;
}

/**
 * The decoder's field list for a route's zod body schema (src/lib/api),
 * whose fields are built with the go-json helpers.
 */
export function goStruct(name: string, qualified: string, schema: z.ZodObject): GoStruct {
  const fields: Record<string, FieldType> = {};
  for (const [key, field] of Object.entries(schema.shape)) {
    const t = goFieldType(field as z.ZodType);
    if (!t) throw new Error(`${name}.${key} is not a go-json field`);
    fields[key] = t;
  }
  return { name, qualified, fields };
}

export class GoJSONError extends Error {}

function quoteChar(c: string): string {
  if (c === "'") return "'\\''";
  if (c === '"') return '\'"\'';
  const code = c.charCodeAt(0);
  if (code >= 0x20 && code < 0x7f) return `'${c}'`;
  if (code < 0x20 || code === 0x7f) return `'\\x${code.toString(16).padStart(2, '0')}'`;
  return `'${c}'`;
}

/**
 * Scan the first JSON value in `src` the way encoding/json's scanner does,
 * returning the end offset or throwing Go's error text. Input is decoded
 * as latin1 so byte offsets and Go's per-byte error characters line up.
 */
function scanValue(src: string, start: number): number {
  let i = start;
  const eof = () => new GoJSONError('unexpected EOF');
  const bad = (ctx: string) => new GoJSONError(`invalid character ${quoteChar(src[i])} ${ctx}`);
  const ws = () => { while (i < src.length && ' \t\r\n'.includes(src[i])) i++; };
  const isDigit = (c: string) => c >= '0' && c <= '9';

  const str = () => {
    i++; // opening quote
    for (;;) {
      if (i >= src.length) throw eof();
      const c = src[i];
      if (c === '"') { i++; return; }
      if (c === '\\') {
        i++;
        if (i >= src.length) throw eof();
        const e = src[i];
        if ('"\\/bfnrt'.includes(e)) { i++; continue; }
        if (e === 'u') {
          i++;
          for (let k = 0; k < 4; k++) {
            if (i >= src.length) throw eof();
            if (!/[0-9a-fA-F]/.test(src[i])) throw bad('in \\u hexadecimal character escape');
            i++;
          }
          continue;
        }
        throw bad('in string escape code');
      }
      if (c.charCodeAt(0) < 0x20) throw bad('in string literal');
      i++;
    }
  };

  const num = () => {
    if (src[i] === '-') { i++; if (i >= src.length) throw eof(); if (!isDigit(src[i])) throw bad('in numeric literal'); }
    if (src[i] === '0') i++;
    else while (i < src.length && isDigit(src[i])) i++;
    if (i < src.length && src[i] === '.') {
      i++;
      if (i >= src.length) throw eof();
      if (!isDigit(src[i])) throw bad('after decimal point in numeric literal');
      while (i < src.length && isDigit(src[i])) i++;
    }
    if (i < src.length && (src[i] === 'e' || src[i] === 'E')) {
      i++;
      if (i < src.length && (src[i] === '+' || src[i] === '-')) i++;
      if (i >= src.length) throw eof();
      if (!isDigit(src[i])) throw bad('in exponent of numeric literal');
      while (i < src.length && isDigit(src[i])) i++;
    }
  };

  const lit = (word: string) => {
    for (let k = 0; k < word.length; k++) {
      if (i >= src.length) throw eof();
      if (src[i] !== word[k]) throw bad(`in literal ${word} (expecting ${quoteChar(word[k])})`);
      i++;
    }
  };

  const value = (): void => {
    ws();
    if (i >= src.length) throw eof();
    const c = src[i];
    if (c === '{') {
      i++; ws();
      if (i >= src.length) throw eof();
      if (src[i] === '}') { i++; return; }
      for (;;) {
        ws();
        if (i >= src.length) throw eof();
        if (src[i] !== '"') throw bad('looking for beginning of object key string');
        str(); ws();
        if (i >= src.length) throw eof();
        if (src[i] !== ':') throw bad('after object key');
        i++;
        value(); ws();
        if (i >= src.length) throw eof();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === '}') { i++; return; }
        throw bad('after object key:value pair');
      }
    }
    if (c === '[') {
      i++; ws();
      if (i >= src.length) throw eof();
      if (src[i] === ']') { i++; return; }
      for (;;) {
        value(); ws();
        if (i >= src.length) throw eof();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === ']') { i++; return; }
        throw bad('after array element');
      }
    }
    if (c === '"') return str();
    if (c === '-' || isDigit(c)) return num();
    if (c === 't') return lit('true');
    if (c === 'f') return lit('false');
    if (c === 'n') return lit('null');
    throw bad('looking for beginning of value');
  };

  value();
  return i;
}

const jsonKind = (v: unknown) =>
  v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'object' ? 'object' : typeof v === 'boolean' ? 'bool' : typeof v;

/**
 * json.NewDecoder(body).Decode(&struct): reads only the first value
 * (trailing bytes ignored), empty body → "EOF", case-insensitive key
 * matching, null leaves the zero value, first type error reported after
 * the rest has been decoded. Result has every field: '' / false / null
 * (for pointer fields) when absent.
 */
export type GoDecodedValue = string | number | boolean | string[] | null;

export function decodeGoJSON(body: Uint8Array, t: GoStruct): Record<string, GoDecodedValue> {
  const src = Buffer.from(body).toString('latin1');
  let start = 0;
  while (start < src.length && ' \t\r\n'.includes(src[start])) start++;
  if (start >= src.length) throw new GoJSONError('EOF');
  const end = scanValue(src, start);
  const parsed = JSON.parse(Buffer.from(body).subarray(start, end).toString('utf8')) as unknown;

  const out: Record<string, GoDecodedValue> = {};
  for (const [name, ft] of Object.entries(t.fields)) {
    const nullable = ft === '*string' || ft === '*bool' || ft === '*int' || ft === '[]string';
    out[name] = ft === 'bool' ? false : nullable ? null : '';
  }
  if (parsed === null) return out;
  const kind = jsonKind(parsed);
  if (kind !== 'object') {
    throw new GoJSONError(`json: cannot unmarshal ${kind === 'bool' ? 'bool' : kind} into Go value of type ${t.qualified}`);
  }
  let firstErr: GoJSONError | null = null;
  for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
    const name = Object.hasOwn(t.fields, key) ? key : Object.keys(t.fields).find((f) => f.toLowerCase() === key.toLowerCase());
    if (!name) continue;
    if (val === null) {
      if (t.fields[name] === '*string' || t.fields[name] === '*bool' || t.fields[name] === '*int') out[name] = null;
      continue;
    }
    const ft = t.fields[name];
    if (ft === '[]string') {
      if (!Array.isArray(val) || val.some(v => typeof v !== 'string')) {
        firstErr ??= new GoJSONError('scopes must be an array of strings');
      } else out[name] = val;
      continue;
    }
    if (ft === '*int') {
      if (typeof val !== 'number' || !Number.isInteger(val)) {
        const k = jsonKind(val);
        firstErr ??= new GoJSONError(
          `json: cannot unmarshal ${k} into Go struct field ${t.name}.${name} of type int`,
        );
      } else {
        out[name] = val;
      }
      continue;
    }
    const want = ft === 'bool' || ft === '*bool' ? 'boolean' : 'string';
    if (typeof val !== want) {
      const k = jsonKind(val);
      firstErr ??= new GoJSONError(
        `json: cannot unmarshal ${k} into Go struct field ${t.name}.${name} of type ${ft === 'bool' || ft === '*bool' ? 'bool' : 'string'}`,
      );
      continue;
    }
    out[name] = val as string | boolean;
  }
  if (firstErr) throw firstErr;
  return out;
}

export type DecodedBody =
  | { ok: true; value: Record<string, GoDecodedValue>; raw: Buffer }
  | { ok: false; error: string; eof: boolean; raw: Buffer };

/**
 * Read + decode like `json.NewDecoder(http.MaxBytesReader(w, r.Body, limit)).Decode(&v)`,
 * also returning the raw body bytes so callers can compute a request digest.
 */
export async function readAndDecodeBody(request: Request, limit: number, t: GoStruct): Promise<DecodedBody> {
  let body: Buffer;
  try {
    body = await readBody(request, limit);
  } catch (e) {
    return { ok: false, error: (e as Error).message, eof: false, raw: Buffer.alloc(0) };
  }
  try {
    return { ok: true, value: decodeGoJSON(body, t), raw: body };
  } catch (e) {
    if (e instanceof GoJSONError) return { ok: false, error: e.message, eof: e.message === 'EOF', raw: body };
    throw e;
  }
}

/**
 * Read + decode like `json.NewDecoder(http.MaxBytesReader(w, r.Body, limit)).Decode(&v)`.
 * Returns the decoded struct or the Go error message.
 */
export async function decodeBody(
  request: Request,
  limit: number,
  t: GoStruct,
): Promise<{ ok: true; value: Record<string, GoDecodedValue> } | { ok: false; error: string; eof: boolean }> {
  const res = await readAndDecodeBody(request, limit, t);
  return res.ok ? { ok: true, value: res.value } : { ok: false, error: res.error, eof: res.eof };
}
