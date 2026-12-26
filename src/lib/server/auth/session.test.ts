import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newStore, tempDir } from '#lib/server/storage/testutil.ts';
import { Store, DB_FILENAME } from '#lib/server/storage/index.ts';
import { LegacySessionCodec } from './legacy-session';
import { LEGACY_SESSION_END, SESSION_COOKIE, SESSION_TTL_MS, SessionStore } from './session';
import { cookieHeaderFrom, fakeCookies } from './testutil';

const SECRET = '0123456789abcdef0123456789abcdef';
function setup() {
  const store = newStore();
  store.upsertUser({ id: '7', username: 'alice' });
  return { store, sessions: new SessionStore(store, SECRET, true) };
}
const req = (cookie: string) => new Request('https://paste.example/', { headers: { cookie } });
async function issue(sessions: SessionStore) {
  const jar = fakeCookies();
  await sessions.setCookie(jar, { userId: '7', username: 'alice' });
  return { jar, request: req(cookieHeaderFrom(jar.setCookieHeaders[0])) };
}
function legacy() {
  return req(SESSION_COOKIE + '=' + new LegacySessionCodec(SECRET, true).encode({ userId: '7', username: 'alice' }));
}

describe('SDK server sessions', () => {
  it('stores an opaque id, keeps cookie name, lifetime and browser attributes', async () => {
    const { sessions } = setup();
    const { jar, request } = await issue(sessions);
    expect(await sessions.fromRequest(request)).toMatchObject({ userId: '7', username: 'alice' });
    expect(jar.setCookieHeaders[0]).toMatch(/^paste_session=[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43};/);
    for (const attribute of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']) {
      expect(jar.setCookieHeaders[0]).toContain(attribute);
    }
    // SDK rounds the remaining absolute lifetime down to whole seconds.
    const maxAge = Number(/Max-Age=(\d+)/.exec(jar.setCookieHeaders[0])![1]);
    expect(maxAge).toBeGreaterThanOrEqual(SESSION_TTL_MS / 1000 - 1);
    expect(maxAge).toBeLessThanOrEqual(SESSION_TTL_MS / 1000);
  });

  it('logout revokes copied cookies, including across store reopen', async () => {
    const { sessions, store } = setup();
    const { request } = await issue(sessions);
    const dir = path.dirname(store.blobDir);
    await sessions.clear(fakeCookies(), request);
    expect(await sessions.fromRequest(request)).toBeNull();
    store.close();
    const reopened = Store.open(dir);
    try {
      expect(await new SessionStore(reopened, SECRET, true).fromRequest(request)).toBeNull();
    } finally { reopened.close(); }
  });

  it('rejects tampered, duplicate and expired cookies', async () => {
    const { sessions } = setup();
    const { request } = await issue(sessions);
    const cookie = request.headers.get('cookie')!;
    expect(await sessions.fromRequest(req(cookie + 'x'))).toBeNull();
    expect(await sessions.fromRequest(req(cookie + '; ' + cookie))).toBeNull();
    vi.useFakeTimers({ now: Date.now() + SESSION_TTL_MS });
    try { expect(await sessions.fromRequest(request)).toBeNull(); }
    finally { vi.useRealTimers(); }
  });

  it('preserves the existing 32-byte SESSION_SECRET contract for non-ASCII values', async () => {
    const { store } = setup();
    const sessions = new SessionStore(store, 'é'.repeat(16), true);
    const { request } = await issue(sessions);
    expect(await sessions.fromRequest(request)).toMatchObject({ userId: '7' });
  });

  it('supports HTTP local open mode', async () => {
    const { store } = setup();
    const { jar } = await issue(new SessionStore(store, SECRET, false));
    expect(jar.setCookieHeaders[0]).not.toContain('Secure');
  });
});

describe('temporary legacy HMAC upgrade', () => {
  // Pin clock inside the migration window so tests stay deterministic past LEGACY_SESSION_END.
  beforeEach(() => { vi.useFakeTimers({ now: LEGACY_SESSION_END - 60_000 }); });
  afterEach(() => { vi.useRealTimers(); });

  it('accepts a valid legacy cookie once and reissues a revocable server cookie', async () => {
    const { sessions } = setup();
    const request = legacy();
    const jar = fakeCookies();
    expect(await sessions.fromRequest(request, jar)).toMatchObject({ userId: '7' });
    expect(jar.setCookieHeaders).toHaveLength(1);
    const upgraded = req(cookieHeaderFrom(jar.setCookieHeaders[0]));
    expect(await sessions.fromRequest(upgraded)).toMatchObject({ userId: '7' });
    expect(await sessions.fromRequest(request, fakeCookies())).toBeNull();
    await sessions.clear(fakeCookies(), upgraded);
    expect(await sessions.fromRequest(upgraded)).toBeNull();
    expect(await sessions.fromRequest(request, fakeCookies())).toBeNull();
  });

  it('a copied legacy cookie cannot upgrade again by changing unused base64url pad bits', async () => {
    const { sessions } = setup();
    const request = legacy();
    const original = request.headers.get('cookie')!;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const alternate = original.slice(0, -1) + alphabet[alphabet.indexOf(original.at(-1)!) ^ 1];
    // Same authenticated bytes, a different literal cookie value.
    expect(new LegacySessionCodec(SECRET, true).decode(alternate.slice('paste_session='.length))).toMatchObject({ userId: '7' });
    expect(await sessions.fromRequest(request, fakeCookies())).toMatchObject({ userId: '7' });
    expect(await sessions.fromRequest(req(alternate), fakeCookies())).toBeNull();
  });

  it('only one concurrent legacy upgrade succeeds', async () => {
    const { sessions } = setup();
    const request = legacy();
    const results = await Promise.all([
      sessions.fromRequest(request, fakeCookies()), sessions.fromRequest(request, fakeCookies()),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('logout as the first legacy request also revokes its replacement', async () => {
    const { sessions } = setup();
    const request = legacy();
    const jar = fakeCookies();
    await sessions.fromRequest(request, jar);
    const upgraded = req(cookieHeaderFrom(jar.setCookieHeaders[0]));
    await sessions.clear(jar, request);
    expect(await sessions.fromRequest(upgraded)).toBeNull();
    expect(await sessions.fromRequest(request, fakeCookies())).toBeNull();
  });

  it('refuses legacy cookies at the cutoff, while new sessions still work', async () => {
    const { sessions } = setup();
    // Move less than 30 days, so this proves the cutoff rather than TTL expiry.
    vi.useFakeTimers({ now: LEGACY_SESSION_END - 1 });
    const recentLegacy = legacy();
    const recent = await issue(sessions);
    vi.setSystemTime(LEGACY_SESSION_END);
    try {
      expect(await sessions.fromRequest(recentLegacy, fakeCookies())).toBeNull();
      expect(await sessions.fromRequest(recent.request)).toMatchObject({ userId: '7' });
    } finally { vi.useRealTimers(); }
  });

  it('rejects tampered/expired legacy cookies and inactive or missing users', async () => {
    const { sessions, store } = setup();
    const request = legacy();
    expect(await sessions.fromRequest(req(request.headers.get('cookie')! + 'x'), fakeCookies())).toBeNull();
    const expired = new LegacySessionCodec(SECRET, true).encode({ userId: '7', username: 'alice', issuedAt: Math.floor((Date.now() - 2 * SESSION_TTL_MS) / 1000) });
    expect(await sessions.fromRequest(req(SESSION_COOKIE + '=' + expired), fakeCookies())).toBeNull();
    store.setUserActive('7', false);
    expect(await sessions.fromRequest(request, fakeCookies())).toBeNull();
    const missing = new LegacySessionCodec(SECRET, true).encode({ userId: 'ghost', username: 'ghost' });
    expect(await sessions.fromRequest(req(SESSION_COOKIE + '=' + missing), fakeCookies())).toBeNull();
  });

  it('verifies a legacy Go cookie with the same signature bytes', () => {
    const goCookie = 'eyJ1IjoiMSIsIm4iOiJhbGljZSIsInQiOjE3OTAwMDAwMDB9.SeC55sL3cqIapulpyOtnx5qdBHkiJ73b18nHpA-xN1Y';
    vi.useFakeTimers({ now: 1790000000 * 1000 + 60_000 });
    try { expect(new LegacySessionCodec(SECRET, true).decode(goCookie)).toMatchObject({ userId: '1', username: 'alice' }); }
    finally { vi.useRealTimers(); }
  });
});


describe('additive SQLite auth migration', () => {
  it('preserves retired OAuth state and business data through repeat startup and schema rollback', async () => {
    const dir = tempDir();
    let db = new Database(path.join(dir, DB_FILENAME));
    db.exec(`CREATE TABLE oauth_state (state TEXT PRIMARY KEY, code_verifier TEXT NOT NULL, redirect_to TEXT, created_at INTEGER NOT NULL);
      INSERT INTO oauth_state VALUES ('old-state', 'old-verifier', '/mine', 123);`);
    db.close();
    let store = Store.open(dir);
    store.upsertUser({ id: '7', username: 'alice' });
    const sessions = new SessionStore(store, SECRET, true);
    const issued = await issue(sessions);
    store.close();
    store = Store.open(dir);
    expect(await new SessionStore(store, SECRET, true).fromRequest(issued.request)).toMatchObject({ userId: '7' });
    store.close();
    db = new Database(path.join(dir, DB_FILENAME));
    expect(db.prepare('SELECT * FROM oauth_state').all()).toEqual([
      { state: 'old-state', code_verifier: 'old-verifier', redirect_to: '/mine', created_at: 123 },
    ]);
    // Reversing the additive schema loses only session metadata.
    db.exec('DROP TABLE auth_sessions; DROP TABLE auth_legacy_consumed;');
    expect(db.prepare('SELECT id FROM users').all()).toEqual([{ id: '7' }]);
    db.close();
    store = Store.open(dir);
    try {
      expect(store.getUser('7').username).toBe('alice');
      expect(await new SessionStore(store, SECRET, true).fromRequest(issued.request)).toBeNull();
    } finally { store.close(); }
  });
});
