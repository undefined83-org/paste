// A byte-level reimplementation of the parts of Go's encoding/json (v1, as
// shipped in Go 1.26) that the MCP endpoint's wire behaviour depends on.
//
// Why not JSON.parse/JSON.stringify:
//  - MCP clients see Go's exact error strings (e.g. "parse: invalid character
//    'x' looking for beginning of value", "invalid arguments: json: cannot
//    unmarshal number into Go struct field uploadTextArgs.content of type
//    string"), so the scanner and the struct decoder are ported verbatim.
//  - Go matches struct fields case-insensitively, keeps the LAST duplicate
//    key, replaces invalid UTF-8 byte-by-byte with U+FFFD and echoes
//    json.RawMessage values (the JSON-RPC id) byte-for-byte (compacted).
//  - A 400 MiB base64 upload must not be materialised as a JS string: string
//    values decode straight to Buffers (zero-copy when they contain no
//    escapes), and the base64 decoder works on those bytes.
//  - Go marshals map keys sorted and HTML-escapes <, >, & in strings.

// ---------------------------------------------------------------- scanner

const enum St {
  BeginValueOrEmpty, BeginValue, BeginStringOrEmpty, BeginString, EndValue, EndTop,
  InString, InStringEsc, EscU, EscU1, EscU12, EscU123,
  Neg, S1, S0, Dot, Dot0, E, ESign, E0,
  T, Tr, Tru, F, Fa, Fal, Fals, N, Nu, Nul, Error,
}

const enum PS { ObjectKey, ObjectValue, ArrayValue }

const MAX_NESTING_DEPTH = 10000;

export const isSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a;
const isHex = (c: number) => (c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66) || (c >= 0x41 && c <= 0x46);
export const isDigit = (c: number) => c >= 0x30 && c <= 0x39;

/** Go's strconv.IsPrint for a code point (approximation via Unicode categories). */
function isPrint(r: number): boolean {
  if (r === 0x20) return true;
  if (r < 0x20 || r === 0x7f) return false;
  if (r < 0x7f) return true;
  return /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u.test(String.fromCodePoint(r));
}

/** Go's strconv.Quote body (without surrounding quotes) for a single rune. */
function quoteRuneBody(r: number, quote: number): string {
  if (r === quote || r === 0x5c) return '\\' + String.fromCharCode(r);
  if (isPrint(r)) return String.fromCodePoint(r);
  switch (r) {
    case 0x07: return '\\a';
    case 0x08: return '\\b';
    case 0x0c: return '\\f';
    case 0x0a: return '\\n';
    case 0x0d: return '\\r';
    case 0x09: return '\\t';
    case 0x0b: return '\\v';
  }
  if (r < 0x20 || r === 0x7f) return '\\x' + r.toString(16).padStart(2, '0');
  if (r < 0x10000) return '\\u' + r.toString(16).padStart(4, '0');
  return '\\U' + r.toString(16).padStart(8, '0');
}

/** Go's strconv.Quote for a (valid) JS string. */
export function goQuote(s: string): string {
  let out = '"';
  for (const ch of s) {
    const r = ch.codePointAt(0)!;
    // Lone surrogates cannot come from UTF-8; Go would print U+FFFD.
    out += r >= 0xd800 && r <= 0xdfff ? '\\ufffd' : quoteRuneBody(r, 0x22);
  }
  return out + '"';
}

/** encoding/json quoteChar: the byte as a rune U+00XX, single-quoted. */
function quoteChar(c: number): string {
  if (c === 0x27) return `'\\''`;
  if (c === 0x22) return `'"'`;
  return "'" + quoteRuneBody(c, 0x22) + "'";
}

export class SyntaxError extends Error {}

class Scanner {
  step: St = St.BeginValue;
  endTop = false;
  parseState: PS[] = [];
  err: string | null = null;

  private error(c: number, context: string): boolean {
    this.step = St.Error;
    this.err = 'invalid character ' + quoteChar(c) + ' ' + context;
    return false;
  }

  private push(c: number, ps: PS): boolean {
    this.parseState.push(ps);
    if (this.parseState.length <= MAX_NESTING_DEPTH) return true;
    return this.error(c, 'exceeded max depth');
  }

  private pop() {
    this.parseState.pop();
    if (this.parseState.length === 0) {
      this.step = St.EndTop;
      this.endTop = true;
    } else {
      this.step = St.EndValue;
    }
  }

  /** One transition. Returns false on scanError. */
  feed(c: number): boolean {
    switch (this.step) {
      case St.BeginValueOrEmpty:
        if (isSpace(c)) return true;
        if (c === 0x5d) return this.endValue(c);
        return this.beginValue(c);
      case St.BeginValue:
        return this.beginValue(c);
      case St.BeginStringOrEmpty:
        if (isSpace(c)) return true;
        if (c === 0x7d) {
          this.parseState[this.parseState.length - 1] = PS.ObjectValue;
          return this.endValue(c);
        }
        return this.beginString(c);
      case St.BeginString:
        return this.beginString(c);
      case St.EndValue:
        return this.endValue(c);
      case St.EndTop:
        return this.endTopFn(c);
      case St.InString:
        if (c === 0x22) { this.step = St.EndValue; return true; }
        if (c === 0x5c) { this.step = St.InStringEsc; return true; }
        if (c < 0x20) return this.error(c, 'in string literal');
        return true;
      case St.InStringEsc:
        switch (c) {
          case 0x62: case 0x66: case 0x6e: case 0x72: case 0x74: case 0x5c: case 0x2f: case 0x22:
            this.step = St.InString; return true;
          case 0x75:
            this.step = St.EscU; return true;
        }
        return this.error(c, 'in string escape code');
      case St.EscU:
      case St.EscU1:
      case St.EscU12:
      case St.EscU123:
        if (isHex(c)) {
          this.step = this.step === St.EscU123 ? St.InString : this.step + 1;
          return true;
        }
        return this.error(c, 'in \\u hexadecimal character escape');
      case St.Neg:
        if (c === 0x30) { this.step = St.S0; return true; }
        if (c >= 0x31 && c <= 0x39) { this.step = St.S1; return true; }
        return this.error(c, 'in numeric literal');
      case St.S1:
        if (isDigit(c)) return true;
        return this.state0(c);
      case St.S0:
        return this.state0(c);
      case St.Dot:
        if (isDigit(c)) { this.step = St.Dot0; return true; }
        return this.error(c, 'after decimal point in numeric literal');
      case St.Dot0:
        if (isDigit(c)) return true;
        if (c === 0x65 || c === 0x45) { this.step = St.E; return true; }
        return this.endValue(c);
      case St.E:
        if (c === 0x2b || c === 0x2d) { this.step = St.ESign; return true; }
        return this.eSign(c);
      case St.ESign:
        return this.eSign(c);
      case St.E0:
        if (isDigit(c)) return true;
        return this.endValue(c);
      case St.T: return this.lit(c, 0x72, St.Tr, "in literal true (expecting 'r')");
      case St.Tr: return this.lit(c, 0x75, St.Tru, "in literal true (expecting 'u')");
      case St.Tru: return this.lit(c, 0x65, St.EndValue, "in literal true (expecting 'e')");
      case St.F: return this.lit(c, 0x61, St.Fa, "in literal false (expecting 'a')");
      case St.Fa: return this.lit(c, 0x6c, St.Fal, "in literal false (expecting 'l')");
      case St.Fal: return this.lit(c, 0x73, St.Fals, "in literal false (expecting 's')");
      case St.Fals: return this.lit(c, 0x65, St.EndValue, "in literal false (expecting 'e')");
      case St.N: return this.lit(c, 0x75, St.Nu, "in literal null (expecting 'u')");
      case St.Nu: return this.lit(c, 0x6c, St.Nul, "in literal null (expecting 'l')");
      case St.Nul: return this.lit(c, 0x6c, St.EndValue, "in literal null (expecting 'l')");
      case St.Error:
        return false;
    }
  }

  private lit(c: number, want: number, next: St, msg: string): boolean {
    if (c === want) { this.step = next; return true; }
    return this.error(c, msg);
  }

  private eSign(c: number): boolean {
    if (isDigit(c)) { this.step = St.E0; return true; }
    return this.error(c, 'in exponent of numeric literal');
  }

  private state0(c: number): boolean {
    if (c === 0x2e) { this.step = St.Dot; return true; }
    if (c === 0x65 || c === 0x45) { this.step = St.E; return true; }
    return this.endValue(c);
  }

  private beginValue(c: number): boolean {
    if (isSpace(c)) return true;
    switch (c) {
      case 0x7b: this.step = St.BeginStringOrEmpty; return this.push(c, PS.ObjectKey);
      case 0x5b: this.step = St.BeginValueOrEmpty; return this.push(c, PS.ArrayValue);
      case 0x22: this.step = St.InString; return true;
      case 0x2d: this.step = St.Neg; return true;
      case 0x30: this.step = St.S0; return true;
      case 0x74: this.step = St.T; return true;
      case 0x66: this.step = St.F; return true;
      case 0x6e: this.step = St.N; return true;
    }
    if (c >= 0x31 && c <= 0x39) { this.step = St.S1; return true; }
    return this.error(c, 'looking for beginning of value');
  }

  private beginString(c: number): boolean {
    if (isSpace(c)) return true;
    if (c === 0x22) { this.step = St.InString; return true; }
    return this.error(c, 'looking for beginning of object key string');
  }

  private endValue(c: number): boolean {
    const n = this.parseState.length;
    if (n === 0) {
      this.step = St.EndTop;
      this.endTop = true;
      return this.endTopFn(c);
    }
    if (isSpace(c)) { this.step = St.EndValue; return true; }
    switch (this.parseState[n - 1]) {
      case PS.ObjectKey:
        if (c === 0x3a) { this.parseState[n - 1] = PS.ObjectValue; this.step = St.BeginValue; return true; }
        return this.error(c, 'after object key');
      case PS.ObjectValue:
        if (c === 0x2c) { this.parseState[n - 1] = PS.ObjectKey; this.step = St.BeginString; return true; }
        if (c === 0x7d) { this.pop(); return true; }
        return this.error(c, 'after object key:value pair');
      case PS.ArrayValue:
        if (c === 0x2c) { this.step = St.BeginValue; return true; }
        if (c === 0x5d) { this.pop(); return true; }
        return this.error(c, 'after array element');
    }
    return this.error(c, '');
  }

  // Go's stateEndTop records the error but returns scanEnd; the caller's
  // next step (stateError) or eof() reports it.
  private endTopFn(c: number): boolean {
    if (!isSpace(c)) this.error(c, 'after top-level value');
    return true;
  }

  eof(): string | null {
    if (this.err !== null) return this.err;
    if (this.endTop) return null;
    this.feed(0x20);
    if (this.endTop) return null;
    if (this.err === null) this.err = 'unexpected end of JSON input';
    return this.err;
  }
}

/**
 * Go's checkValid: returns the SyntaxError message, or null if data is one
 * valid JSON value. String bodies are skipped with native indexOf so a
 * 400 MiB base64 string costs a few memchr passes, not a JS loop per byte.
 */
export function checkValid(data: Uint8Array): string | null {
  const s = new Scanner();
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const n = buf.length;
  let i = 0;
  // Cached positions of the next '"' and '\\' (n when none), so the scan
  // stays linear however many escapes a string holds.
  let nextQ = -1;
  let nextB = -1;
  while (i < n) {
    if (s.step === St.InString) {
      // Fast path: jump to the next '"' or '\\', then check the skipped
      // run for control characters (which Go rejects in strings).
      if (nextQ < i) { nextQ = buf.indexOf(0x22, i); if (nextQ < 0) nextQ = n; }
      if (nextB < i) { nextB = buf.indexOf(0x5c, i); if (nextB < 0) nextB = n; }
      let stop = Math.min(nextQ, nextB);
      for (let j = i; j < stop; j++) {
        if (buf[j] < 0x20) { stop = j; break; }
      }
      i = stop;
      if (i >= n) break;
    }
    if (!s.feed(buf[i])) return s.err;
    i++;
  }
  return s.eof();
}

// ---------------------------------------------------------------- values

/** Index of the first non-space byte at or after i. */
export function skipSpace(buf: Uint8Array, i: number, end = buf.length): number {
  while (i < end && isSpace(buf[i])) i++;
  return i;
}

/** End (exclusive) of the string literal starting at buf[i] === '"'. */
export function skipString(buf: Buffer, i: number): number {
  let j = i + 1;
  for (;;) {
    const q = buf.indexOf(0x22, j);
    if (q < 0) return buf.length;
    let bs = 0;
    for (let k = q - 1; k > i && buf[k] === 0x5c; k--) bs++;
    if (bs % 2 === 0) return q + 1;
    j = q + 1;
  }
}

/** End (exclusive) of the (already validated) JSON value starting at i. */
export function skipValue(buf: Buffer, i: number): number {
  const c = buf[i];
  if (c === 0x22) return skipString(buf, i);
  if (c === 0x7b || c === 0x5b) {
    let depth = 0;
    let j = i;
    while (j < buf.length) {
      const d = buf[j];
      if (d === 0x22) { j = skipString(buf, j); continue; }
      if (d === 0x7b || d === 0x5b) depth++;
      else if (d === 0x7d || d === 0x5d) {
        depth--;
        if (depth === 0) return j + 1;
      }
      j++;
    }
    return j;
  }
  let j = i;
  while (j < buf.length) {
    const d = buf[j];
    if (isSpace(d) || d === 0x2c || d === 0x7d || d === 0x5d || d === 0x3a) break;
    j++;
  }
  return j;
}
