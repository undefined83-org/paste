import { createHash } from 'node:crypto';
import { readCookie, serverSessions } from '@paste/auth';
import type { Cookies } from '@sveltejs/kit';
import { isActive, type Store } from '#lib/server/storage/index.ts';
import { counters } from './counters';
import { LegacySessionCodec, SESSION_COOKIE, SESSION_TTL_MS, type SessionPayload } from './legacy-session';

export { SESSION_COOKIE, SESSION_TTL_MS, type SessionPayload };
/** Remove upgradeLegacyCookie and legacy-session.ts after this migration window. */
export const LEGACY_SESSION_END = Date.parse('2026-12-22T00:00:00Z');

type CookieWriter = Pick<Cookies, 'set'>;

/** Apply the SDK cookie policy, retaining HTTP support for local open mode. */
export function setAuthCookie(cookies: CookieWriter, serialized: string, secure: boolean): void {
  const [pair, ...attributes] = serialized.split('; ');
  const eq = pair.indexOf('=');
  const maxAge = Number(attributes.find((s) => s.startsWith('Max-Age='))!.slice(8));
  cookies.set(pair.slice(0, eq), pair.slice(eq + 1), {
    path: '/', httpOnly: true, secure, sameSite: 'lax', maxAge,
    expires: maxAge === 0 ? new Date(0) : new Date(Date.now() + maxAge * 1000),
    encode: (s) => s,
  });
}

/** Paste's SDK sessions, persisted in SQLite and revocable on sign-out. */
export class SessionStore {
  readonly secret: Buffer;
  readonly sdkSecret: string;
  readonly sdk;
  private readonly upgraded = new WeakMap<Request, Request>();

  constructor(private readonly store: Store, private readonly signingSecret: string, readonly secure: boolean) {
    this.secret = Buffer.from(signingSecret, 'utf8');
    // Config requires 32 UTF-8 bytes; the SDK requires 32 characters. Encode
    // the same key bytes so existing non-ASCII secrets keep working too.
    this.sdkSecret = this.secret.toString('hex');
    this.sdk = serverSessions<SessionPayload>({
      cookieName: SESSION_COOKIE, secret: this.sdkSecret, store: store.sessionStore<SessionPayload>(),
      idleSeconds: SESSION_TTL_MS / 1000, absoluteSeconds: SESSION_TTL_MS / 1000, counters,
    });
  }

  async setCookie(cookies: CookieWriter, data: SessionPayload): Promise<void> {
    const issued = await this.sdk.create(data);
    setAuthCookie(cookies, issued.setCookie, this.secure);
  }

  async fromRequest(request: Request, cookies?: CookieWriter): Promise<SessionPayload | null> {
    const record = await this.sdk.read(request);
    if (record) return record.data;
    return cookies ? this.upgradeLegacyCookie(request, cookies) : null;
  }

  /**
   * TEMPORARY LEGACY ACCEPTANCE — delete after LEGACY_SESSION_END.
   * Verify the old HMAC + TTL, accept only an active existing user, and claim
   * its hash once. A copied old cookie cannot resurrect a revoked session.
   */
  private async upgradeLegacyCookie(request: Request, cookies: CookieWriter): Promise<SessionPayload | null> {
    if (Date.now() >= LEGACY_SESSION_END) return null;
    const raw = readCookie(request, SESSION_COOKIE);
    if (!raw) return null;
    let data: SessionPayload;
    try {
      data = new LegacySessionCodec(this.signingSecret, this.secure).decode(raw);
      if (!isActive(this.store.getUser(data.userId))) return null;
    } catch {
      return null;
    }
    // Hash authenticated bytes, not their base64url spelling: the legacy
    // decoder accepts equivalent encodings with different unused pad bits.
    const hash = createHash('sha256').update(Buffer.from(raw.slice(0, raw.indexOf('.')), 'base64url')).digest('hex');
    if (this.store.legacySessionConsumed(hash)) return null;
    const issued = await this.sdk.create(data);
    const replacement = new Request(request.url, { headers: { cookie: issued.setCookie.split(';')[0] } });
    if (!this.store.consumeLegacySession(hash)) {
      await this.sdk.revoke(replacement);
      return null;
    }
    this.upgraded.set(request, replacement);
    setAuthCookie(cookies, issued.setCookie, this.secure);
    return data;
  }

  async clear(cookies: CookieWriter, request: Request): Promise<void> {
    await this.sdk.revoke(request);
    // Logout can itself be the request that upgraded a legacy cookie.
    const replacement = this.upgraded.get(request);
    if (replacement) await this.sdk.revoke(replacement);
    setAuthCookie(cookies, this.sdk.clearCookie, this.secure);
  }
}
