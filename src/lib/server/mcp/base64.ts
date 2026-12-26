// Go's mcp.decodeBase64: try StdEncoding, RawStdEncoding, URLEncoding,
// RawURLEncoding in that order and take the first that decodes. Go's
// decoders are non-strict (trailing bits ignored) and skip '\r' / '\n'
// anywhere in the input. Node's Buffer.from(s, 'base64') is lenient about
// garbage, so this validates by hand and decodes straight from bytes
// (no intermediate JS string for multi-hundred-MiB uploads).

const INVALID = 0xff;
const TABLE = new Uint8Array(256).fill(INVALID);
{
  const std = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < std.length; i++) TABLE[std.charCodeAt(i)] = i;
  // '+' '/' (std) and '-' '_' (url) share values 62/63; which alphabet is
  // allowed is decided in the validation pass.
  TABLE[0x2b] = 62; TABLE[0x2f] = 63;
  TABLE[0x2d] = 62; TABLE[0x5f] = 63;
}

export class Base64Error extends Error {
  constructor() { super('invalid base64'); }
}

export function decodeBase64(src: Uint8Array): Buffer {
  let n = 0;          // significant (non-newline) characters, incl. '='
  let pads = 0;
  let afterPad = false; // a data char after '='
  let hasStd = false;
  let hasUrl = false;
  let invalid = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === 0x0a || c === 0x0d) continue;
    n++;
    if (c === 0x3d) { pads++; continue; }
    if (pads > 0) afterPad = true;
    if (c === 0x2b || c === 0x2f) hasStd = true;
    else if (c === 0x2d || c === 0x5f) hasUrl = true;
    else if (TABLE[c] === INVALID) { invalid = true; break; }
  }
  if (invalid || (hasStd && hasUrl)) throw new Base64Error();
  const paddedOk = !afterPad && pads <= 2 && n % 4 === 0;
  const rawOk = pads === 0 && n % 4 !== 1;
  // Std / RawStd need no url chars; URL / RawURL need no std chars. Both
  // alphabets decode identically here, so only validity matters.
  const alphabetOk = !(hasStd && hasUrl);
  let dataChars: number;
  if (alphabetOk && paddedOk) dataChars = n - pads;
  else if (alphabetOk && rawOk) dataChars = n;
  else throw new Base64Error();

  const outLen = Math.floor((dataChars * 6) / 8);
  const out = Buffer.allocUnsafe(outLen);
  let acc = 0;
  let bits = 0;
  let w = 0;
  for (let i = 0; i < src.length && w < outLen; i++) {
    const c = src[i];
    if (c === 0x0a || c === 0x0d || c === 0x3d) continue;
    acc = ((acc << 6) | TABLE[c]) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[w++] = (acc >> bits) & 0xff;
    }
  }
  return out;
}
