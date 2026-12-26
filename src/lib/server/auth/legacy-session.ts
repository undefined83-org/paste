// Signed session cookie (Go: internal/auth/session.go).
//
// Cookie value: <base64url(json)>.<base64url(hmac-sha256(json))>, both
// without padding. The JSON is produced exactly like Go's json.Marshal of
// SessionPayload (key order u n e d a t, omitempty on e/d/a, HTML-safe
// escaping), so cookies issued by either implementation verify in the other.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE = 'paste_session';
/** 30 days, in milliseconds. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface SessionPayload {
  userId: string; // u
  username: string; // n
  email?: string; // e (omitempty)
  name?: string; // d (omitempty)
  avatarUrl?: string; // a (omitempty)
  issuedAt?: number; // t, unix seconds; 0/undefined = now on encode
}

export class SessionError extends Error {}

// Go's encoding/json string encoder: escapes ", \, control chars, and (HTML
// safe mode, the json.Marshal default) <, >, &, U+2028, U+2029.
function goJSONString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (c < 0x20) {
      if (ch === '\n') out += '\\n';
      else if (ch === '\r') out += '\\r';
      else if (ch === '\t') out += '\\t';
      else if (ch === '\b') out += '\\b';
      else if (ch === '\f') out += '\\f';
      else out += '\\u00' + c.toString(16).padStart(2, '0');
    } else if (ch === '<' || ch === '>' || ch === '&') {
      out += '\\u00' + c.toString(16);
    } else if (c === 0x2028 || c === 0x2029) {
      out += '\\u' + c.toString(16);
    } else if (c >= 0xd800 && c <= 0xdfff) {
      out += '�'; // lone surrogate = invalid UTF-8 in Go -> U+FFFD
    } else out += ch;
  }
  return out + '"';
}

/** Go json.Marshal(SessionPayload). Exported for tests. */
export function marshalPayload(p: Required<Pick<SessionPayload, 'userId' | 'username' | 'issuedAt'>> & SessionPayload): string {
  let s = '{"u":' + goJSONString(p.userId) + ',"n":' + goJSONString(p.username);
  if (p.email) s += ',"e":' + goJSONString(p.email);
  if (p.name) s += ',"d":' + goJSONString(p.name);
  if (p.avatarUrl) s += ',"a":' + goJSONString(p.avatarUrl);
  return s + ',"t":' + String(p.issuedAt) + '}';
}

// base64.RawURLEncoding.DecodeString: Go skips \r and \n, rejects padding
// and any other character outside the URL alphabet.
function rawURLDecode(s: string): Buffer {
  const t = s.replace(/[\r\n]/g, '');
  if (!/^[A-Za-z0-9_-]*$/.test(t) || t.length % 4 === 1) {
    throw new SessionError('illegal base64 data');
  }
  return Buffer.from(t, 'base64url');
}

const FIELD: Record<string, keyof SessionPayload> = {
  u: 'userId', n: 'username', e: 'email', d: 'name', a: 'avatarUrl', t: 'issuedAt',
};

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

// json.Unmarshal into SessionPayload: keys match case-insensitively, the
// last duplicate wins, unknown keys are ignored, null leaves the zero value,
// and a type mismatch is an error. `t` must be an int64 literal.
function unmarshalPayload(body: string): SessionPayload {
  const tLiterals: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(body, function (this: unknown, key: string, value: unknown, ctx?: { source?: string }) {
      if (typeof value === 'number' && key.toLowerCase() === 't') tLiterals.push(ctx?.source ?? String(value));
      return value;
    });
  } catch (e) {
    throw new SessionError((e as Error).message);
  }
  const p: SessionPayload = { userId: '', username: '', issuedAt: 0 };
  if (raw === null) return p;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SessionError('json: cannot unmarshal into SessionPayload');
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const f = FIELD[k.toLowerCase()];
    if (!f || v === null) continue;
    if (f === 'issuedAt') {
      if (typeof v !== 'number') throw new SessionError('json: cannot unmarshal into int64');
      // The reviver saw top-level numbers in document order; the last one
      // whose key folds to "t" is the one that won.
      const lit = tLiterals.length ? tLiterals[tLiterals.length - 1] : String(v);
      if (!/^-?\d+$/.test(lit)) throw new SessionError('json: cannot unmarshal number into int64');
      const n = BigInt(lit);
      if (n < INT64_MIN || n > INT64_MAX) throw new SessionError('json: number out of range');
      p.issuedAt = Number(n);
    } else {
      if (typeof v !== 'string') throw new SessionError('json: cannot unmarshal into string');
      (p as unknown as Record<string, string>)[f] = v;
    }
  }
  return p;
}

export class LegacySessionCodec {
  readonly secret: Buffer;
  readonly secure: boolean;

  constructor(secret: string, secure: boolean) {
    this.secret = Buffer.from(secret, 'utf8');
    this.secure = secure;
  }

  private sign(body: Buffer): Buffer {
    return createHmac('sha256', this.secret).update(body).digest();
  }

  /** "<base64-payload>.<base64-mac>". issuedAt 0/undefined means now. */
  encode(p: SessionPayload): string {
    const issuedAt = p.issuedAt ? p.issuedAt : Math.floor(Date.now() / 1000);
    const body = Buffer.from(marshalPayload({ ...p, issuedAt }), 'utf8');
    return body.toString('base64url') + '.' + this.sign(body).toString('base64url');
  }

  /** Parses and verifies a cookie value; throws SessionError when tampered/expired. */
  decode(v: string): SessionPayload {
    const dot = v.indexOf('.');
    if (dot === -1) throw new SessionError('session: malformed');
    let body: Buffer;
    let mac: Buffer;
    try {
      body = rawURLDecode(v.slice(0, dot));
    } catch (e) {
      throw new SessionError('session: body: ' + (e as Error).message);
    }
    try {
      mac = rawURLDecode(v.slice(dot + 1));
    } catch (e) {
      throw new SessionError('session: mac: ' + (e as Error).message);
    }
    const want = this.sign(body);
    if (mac.length !== want.length || !timingSafeEqual(mac, want)) {
      throw new SessionError('session: bad signature');
    }
    const p = unmarshalPayload(body.toString('utf8'));
    if (Date.now() - (p.issuedAt ?? 0) * 1000 > SESSION_TTL_MS) {
      throw new SessionError('session: expired');
    }
    return p;
  }

}
