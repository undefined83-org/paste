// Password-protected pastes (paste#13): hashing, generated passphrases,
// the per-paste unlock cookie, the wrong-guess limiter, and the one access
// check every protected surface calls (`passwordGate`).
//
// Rules (CLAUDE.md "Password protection"):
//  - Only a slow hash is stored: scrypt with a per-paste random salt, the
//    parameters stored next to it. Comparison is timingSafeEqual.
//  - A password is never logged, never put in a URL, a redirect or an error.
//  - Visibility runs first (canAccess). A paste the caller may not see stays
//    the plain 404; the password gate only applies to a paste they may see.
//  - The owner and admins pass without the password.
import { createHmac, randomBytes, randomInt, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { Identity } from './auth/identity';
import type { Paste } from './storage/types';
import { WORDS } from './wordlist';
import { app } from './app';
import type { GuessLimits } from './storage/guess-limits';

// ---------------------------------------------------------------- input

/** Upper bound on a password, in UTF-8 bytes (scrypt input stays small). */
export const PASSWORD_MAX_BYTES = 256;

/** Request header carrying a paste password on REST reads (UTF-8). */
export const PASSWORD_HEADER = 'x-paste-password';

/**
 * The form a password is hashed and compared in: Unicode NFC, surrounding
 * whitespace dropped (a passphrase copied out of a chat often brings a
 * trailing space or newline along).
 */
export function normalizePassword(pw: string): string {
  return pw.normalize('NFC').trim();
}

/** Error text for a password a caller wants to set, or null when it is acceptable. */
export function validateNewPassword(pw: string): string | null {
  const n = normalizePassword(pw);
  if (n === '') return 'password must not be blank';
  if (Buffer.byteLength(n, 'utf8') > PASSWORD_MAX_BYTES) return `password longer than ${PASSWORD_MAX_BYTES} bytes`;
  for (let i = 0; i < n.length; i++) {
    const c = n.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return 'password must not contain control characters';
  }
  return null;
}

/**
 * The X-Paste-Password header, decoded as UTF-8 (undici hands header bytes
 * back as latin1). null when absent.
 */
export function headerPassword(request: Request): string | null {
  const v = request.headers.get(PASSWORD_HEADER);
  if (v === null) return null;
  return Buffer.from(v, 'latin1').toString('utf8');
}

// ---------------------------------------------------------------- hashing

/**
 * scrypt cost. N=2^15, r=8 is 32 MiB and roughly 50-100 ms per hash; libuv's
 * four worker threads cap concurrent hashing at 128 MiB. The parameters are
 * stored with every hash, so raising them later only affects new hashes.
 */
export const SCRYPT_PARAMS = { N: 1 << 15, r: 8, p: 1 } as const;
const KEY_LEN = 32;
const SALT_LEN = 16;
// Bounds for parameters read back from the database.
const MAX_N = 1 << 20;
const MAX_R = 32;
const MAX_P = 16;

function scryptAsync(pw: Buffer, salt: Buffer, keylen: number, o: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(pw, salt, keylen, o, (err, dk) => (err ? reject(err) : resolve(dk)));
  });
}

const maxmem = (N: number, r: number) => 128 * N * r * 2;

/**
 * "scrypt$N$r$p$<salt b64url>$<key b64url>". The caller has validated the
 * password (validateNewPassword).
 */
export async function hashPassword(pw: string): Promise<string> {
  const { N, r, p } = SCRYPT_PARAMS;
  const salt = randomBytes(SALT_LEN);
  const dk = await scryptAsync(Buffer.from(normalizePassword(pw), 'utf8'), salt, KEY_LEN, { N, r, p, maxmem: maxmem(N, r) });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64url')}$${dk.toString('base64url')}`;
}

interface Parsed {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  key: Buffer;
}

function parseHash(stored: string): Parsed | null {
  const m = /^scrypt\$(\d{1,8})\$(\d{1,3})\$(\d{1,3})\$([A-Za-z0-9_-]{16,})\$([A-Za-z0-9_-]{16,})$/.exec(stored);
  if (!m) return null;
  const N = Number(m[1]);
  const r = Number(m[2]);
  const p = Number(m[3]);
  if (N < 2 || N > MAX_N || (N & (N - 1)) !== 0 || r < 1 || r > MAX_R || p < 1 || p > MAX_P) return null;
  return { N, r, p, salt: Buffer.from(m[4], 'base64url'), key: Buffer.from(m[5], 'base64url') };
}

/** True when `pw` matches the stored hash. A malformed hash never matches. */
export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const h = parseHash(stored);
  if (!h) return false;
  const n = Buffer.from(normalizePassword(pw), 'utf8');
  if (n.length === 0 || n.length > PASSWORD_MAX_BYTES * 4) return false;
  const dk = await scryptAsync(n, h.salt, h.key.length, { N: h.N, r: h.r, p: h.p, maxmem: maxmem(h.N, h.r) });
  return dk.length === h.key.length && timingSafeEqual(dk, h.key);
}

// ---------------------------------------------------------------- passphrases

export const PASSPHRASE_WORDS = 4;

/**
 * Four words from the built-in list (7772 words, 51.7 bits), uniform via
 * crypto.randomInt, joined with hyphens: "amber-lantern-quiet-orbit".
 */
export function generatePassphrase(words = PASSPHRASE_WORDS): string {
  const out: string[] = [];
  for (let i = 0; i < words; i++) out.push(WORDS[randomInt(WORDS.length)]);
  return out.join('-');
}

// ---------------------------------------------------------------- unlock cookie

/** How long a browser stays unlocked after the right password: 7 days. */
export const UNLOCK_TTL_SECONDS = 7 * 24 * 60 * 60;

/** One cookie per paste, scoped to Path=/{id} so it reaches /{id}, /{id}/raw, /{id}/files/… only. */
export function unlockCookieName(pasteId: string): string {
  return 'paste_unlock_' + pasteId;
}

// A key of its own, derived from SESSION_SECRET, so an unlock MAC can never
// be confused with a session MAC.
function unlockKey(secret: Buffer): Buffer {
  return createHmac('sha256', secret).update('paste-unlock-cookie/v1').digest();
}

// The stored hash (which embeds the per-paste salt) is part of the MAC:
// changing, resetting or removing the password invalidates every cookie.
function unlockMac(secret: Buffer, pasteId: string, exp: number, passwordHash: string): Buffer {
  return createHmac('sha256', unlockKey(secret)).update(`v1\n${pasteId}\n${exp}\n${passwordHash}`).digest();
}

/** Cookie value "<exp unix>.<mac b64url>" for a protected paste. */
export function issueUnlock(secret: Buffer, p: Pick<Paste, 'id' | 'passwordHash'>, nowMs = Date.now()): string {
  const exp = Math.floor(nowMs / 1000) + UNLOCK_TTL_SECONDS;
  return `${exp}.${unlockMac(secret, p.id, exp, p.passwordHash).toString('base64url')}`;
}

/** True when `value` is an unexpired unlock for exactly this paste and its current password. */
export function verifyUnlock(secret: Buffer, p: Pick<Paste, 'id' | 'passwordHash'>, value: string, nowMs = Date.now()): boolean {
  if (!p.passwordHash) return false;
  const m = /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!m) return false;
  const exp = Number(m[1]);
  if (exp * 1000 <= nowMs) return false;
  const got = Buffer.from(m[2], 'base64url');
  const want = unlockMac(secret, p.id, exp, p.passwordHash);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Every value of cookie `name` in a Cookie header (several paths may each send one). */
function cookieValues(header: string | null, name: string): string[] {
  if (!header) return [];
  const out: string[] = [];
  for (const part of header.split(';')) {
    const t = part.trim();
    const eq = t.indexOf('=');
    if (eq <= 0 || t.slice(0, eq) !== name) continue;
    out.push(t.slice(eq + 1));
  }
  return out;
}

/** Whether the request carries a valid unlock cookie for this paste. */
export function requestUnlocked(secret: Buffer, p: Pick<Paste, 'id' | 'passwordHash'>, request: Request): boolean {
  return cookieValues(request.headers.get('cookie'), unlockCookieName(p.id)).some((v) => verifyUnlock(secret, p, v));
}

/** Options for cookies.set(unlockCookieName(id), issueUnlock(...), …). */
export function unlockCookieOptions(pasteId: string, secure: boolean) {
  return {
    path: '/' + pasteId,
    maxAge: UNLOCK_TTL_SECONDS,
    httpOnly: true,
    secure,
    sameSite: 'lax' as const,
    encode: (s: string) => s,
  };
}

// ---------------------------------------------------------------- guess limits

// Counted per paste and per client in Paste's SQLite (storage/guess-limits.ts, paste#68).
const guessLimits = (): GuessLimits => app().store.guesses;

/**
 * IPv6 clients are counted per /64 (one host usually holds the whole
 * prefix); IPv4 and IPv4-mapped addresses as they are.
 */
export function ipKey(addr: string): string {
  if (!addr.includes(':') || addr.includes('.')) return addr;
  const [head, tail = null] = addr.split('::');
  const h = head === '' ? [] : head.split(':');
  const t = tail === null || tail === '' ? [] : tail.split(':');
  const groups = tail === null ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return groups.slice(0, 4).map((g) => (g || '0').toLowerCase().replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

/** Who a guess is counted against: the signed-in user, else the client address. */
export function clientKey(identity: Identity, getClientAddress?: () => string): string {
  if (identity.userId !== '') return 'u:' + identity.userId;
  let addr = '';
  try {
    addr = getClientAddress?.() ?? '';
  } catch {
    addr = '';
  }
  return 'ip:' + ipKey(addr);
}

// ---------------------------------------------------------------- the gate

export function isProtected(p: Pick<Paste, 'passwordHash'>): boolean {
  return p.passwordHash !== '';
}

/** Owners and admins open a protected paste without the password. */
export function bypassesPassword(p: Pick<Paste, 'ownerId'>, identity: Identity): boolean {
  return (p.ownerId !== '' && p.ownerId === identity.userId) || identity.isAdmin;
}

export type GateResult =
  | { ok: true; via: 'none' | 'owner' | 'cookie' | 'password' }
  | { ok: false; status: 401; reason: 'required' | 'wrong' }
  | { ok: false; status: 429; retryAfter: number };

/**
 * Check a password the client offered. One guess is reserved on the paste and on the client
 * before the hash runs, so concurrent guesses cannot overrun the limit (paste#15); over either
 * limit the answer is 429 without the password being checked at all.
 */
export async function tryPassword(p: Paste, offered: string, client: string, limits: GuessLimits = guessLimits()): Promise<GateResult> {
  const r = await limits.admit(p.id, client);
  if (!('ticket' in r)) return { ok: false, status: 429, retryAfter: r.wait };
  if (await verifyPassword(offered, p.passwordHash)) {
    limits.succeeded(r.ticket);
    return { ok: true, via: 'password' };
  }
  return { ok: false, status: 401, reason: 'wrong' };
}

export interface GateInput {
  identity: Identity;
  /** SESSION_SECRET bytes (app().sessions.secret). */
  secret: Buffer;
  /** Carries the unlock cookie; omit where cookies don't apply (MCP). */
  request?: Request;
  /** Password offered with this request (header / tool argument); null or '' = none. */
  offered: string | null;
  /** clientKey(...) of the caller. */
  client: string;
  /** Optional GuessLimits override (defaults to app().store.guesses). */
  limits?: GuessLimits;
}

/**
 * The single check behind every protected surface. Call it only after the
 * visibility check passed: it never turns into a 404.
 */
export async function passwordGate(p: Paste, g: GateInput): Promise<GateResult> {
  if (!isProtected(p)) return { ok: true, via: 'none' };
  if (bypassesPassword(p, g.identity)) return { ok: true, via: 'owner' };
  if (g.request && requestUnlocked(g.secret, p, g.request)) return { ok: true, via: 'cookie' };
  if (g.offered === null || normalizePassword(g.offered) === '') return { ok: false, status: 401, reason: 'required' };
  return tryPassword(p, g.offered, g.client, g.limits);
}

/** Generic, metadata-free wording for a refusal. */
export function gateMessage(r: Exclude<GateResult, { ok: true }>): string {
  if (r.status === 429) return `too many password attempts; retry in ${r.retryAfter} seconds`;
  return r.reason === 'wrong' ? 'invalid password' : 'password required';
}

// ---- password inputs, shared by REST and MCP (paste#13) ---------------------

export interface PreparedPassword {
  hash: string;
  generated: boolean;
  /** The generated passphrase, returned once to the creator; '' when they chose their own. */
  phrase: string;
}

export const NO_PASSWORD: PreparedPassword = { hash: '', generated: false, phrase: '' };

/**
 * Turn a request's password inputs into what gets stored. `pw` '' and
 * generate=false means no password. Throws an Error whose message is safe
 * to return (it never contains the password).
 */
export async function preparePassword(pw: string, generate: boolean): Promise<PreparedPassword> {
  if (generate && pw !== '') throw new Error('send either password or generate_password, not both');
  if (generate) {
    const phrase = generatePassphrase();
    return { hash: await hashPassword(phrase), generated: true, phrase };
  }
  if (pw === '') return NO_PASSWORD;
  const verr = validateNewPassword(pw);
  if (verr) throw new Error(verr);
  return { hash: await hashPassword(pw), generated: false, phrase: '' };
}
