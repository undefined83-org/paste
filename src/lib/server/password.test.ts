// paste#13: hashing, passphrases, the unlock cookie, the guess limiter and
// the gate, as units.
import { scryptSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { anonymous, type Identity } from '#lib/server/auth/identity.ts';
import {
  PASSWORD_MAX_BYTES,
  SCRYPT_PARAMS,
  UNLOCK_TTL_SECONDS,
  bypassesPassword,
  clientKey,
  generatePassphrase,
  hashPassword,
  ipKey,
  issueUnlock,
  passwordGate,
  requestUnlocked,
  tryPassword,
  unlockCookieName,
  unlockCookieOptions,
  validateNewPassword,
  verifyPassword,
  verifyUnlock,
} from './password';
import type { Paste } from './storage';
import { WORDS } from './wordlist';
import Database from 'better-sqlite3';
import { GUESS_LIMITS, GuessLimits, guessLimitsUp, type GuessLimitOptions } from './storage/guess-limits';
import { newTestApp } from '../../../test/helpers';

const SECRET = Buffer.from('test-secret-must-be-at-least-32-bytes');
const who = (userId: string, isAdmin = false): Identity => ({ ...anonymous(), userId, username: userId, isAdmin, source: 'session' });

function paste(over: Partial<Paste> = {}): Paste {
  return {
    id: 'abc12345', kind: 'text', filename: 'secret.md', contentType: 'text/plain', size: 1, language: '',
    visibility: 'unlisted', ownerId: 'owner', ownerName: 'owner', createdAt: new Date(), updatedAt: null,
    expiresAt: null, blobRef: 'abc12345.0000000000000000', passwordHash: '', passwordGenerated: false, ...over,
  };
}

describe('hashing', () => {
  it('stores scrypt with its parameters and a per-hash salt, never the password', async () => {
    const h = await hashPassword('correct horse');
    expect(h).toMatch(/^scrypt\$32768\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
    expect(h).not.toContain('correct');
    const h2 = await hashPassword('correct horse');
    expect(h2).not.toBe(h); // fresh salt every time
    expect(h2.split('$')[4]).not.toBe(h.split('$')[4]);
    expect(SCRYPT_PARAMS).toEqual({ N: 32768, r: 8, p: 1 });
  });

  it('verifies the right password and rejects wrong ones', async () => {
    const h = await hashPassword('correct horse');
    expect(await verifyPassword('correct horse', h)).toBe(true);
    expect(await verifyPassword('correct horsf', h)).toBe(false);
    expect(await verifyPassword('', h)).toBe(false);
    expect(await verifyPassword('Correct horse', h)).toBe(false);
  });

  it('normalises: surrounding whitespace and Unicode NFC', async () => {
    const h = await hashPassword('  amber-lantern\n');
    expect(await verifyPassword('amber-lantern', h)).toBe(true);
    const nfc = await hashPassword('café');
    expect(await verifyPassword('café', nfc)).toBe(true); // NFD input
  });

  it('honours the parameters stored with the hash', async () => {
    const salt = Buffer.from('0123456789abcdef');
    const key = scryptSync('pw', salt, 32, { N: 1024, r: 8, p: 1 });
    const stored = `scrypt$1024$8$1$${salt.toString('base64url')}$${key.toString('base64url')}`;
    expect(await verifyPassword('pw', stored)).toBe(true);
    expect(await verifyPassword('px', stored)).toBe(false);
  });

  it('never matches a malformed or out-of-bounds hash', async () => {
    for (const bad of ['', 'plain', 'scrypt$1000$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'scrypt$2097152$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA']) {
      expect(await verifyPassword('x', bad)).toBe(false);
    }
  });

  it('validates new passwords', () => {
    expect(validateNewPassword('ok')).toBeNull();
    expect(validateNewPassword('   ')).toBe('password must not be blank');
    expect(validateNewPassword('a'.repeat(PASSWORD_MAX_BYTES + 1))).toMatch(/longer than/);
    expect(validateNewPassword('a\u0000b')).toMatch(/control/);
  });
});

describe('generated passphrases', () => {
  it('uses a built-in list of at least 2048 distinct lowercase words (>= 44 bits for four)', () => {
    expect(WORDS.length).toBeGreaterThanOrEqual(2048);
    expect(new Set(WORDS).size).toBe(WORDS.length);
    for (const w of WORDS) expect(w).toMatch(/^[a-z]+$/);
    expect(4 * Math.log2(WORDS.length)).toBeGreaterThanOrEqual(44);
  });

  it('is four hyphen-joined words from the list, different each time', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const p = generatePassphrase();
      const parts = p.split('-');
      expect(parts).toHaveLength(4);
      for (const w of parts) expect(WORDS).toContain(w);
      seen.add(p);
    }
    expect(seen.size).toBe(50);
  });
});

describe('unlock cookie', () => {
  const p = paste({ passwordHash: 'scrypt$32768$8$1$c2FsdHNhbHRzYWx0c2FsdA$a2V5a2V5a2V5a2V5a2V5a2V5a2V5a2V5a2V5a2V5a2U' });

  it('verifies for the paste and password it was issued for', () => {
    const v = issueUnlock(SECRET, p);
    expect(v).toMatch(/^\d+\.[A-Za-z0-9_-]{43}$/);
    expect(verifyUnlock(SECRET, p, v)).toBe(true);
  });

  it('rejects a tampered value', () => {
    const v = issueUnlock(SECRET, p);
    const [exp, mac] = v.split('.');
    const flipped = mac.slice(0, -2) + (mac.at(-2) === 'A' ? 'B' : 'A') + mac.at(-1);
    expect(verifyUnlock(SECRET, p, `${exp}.${flipped}`)).toBe(false);
    expect(verifyUnlock(SECRET, p, `${Number(exp) + 3600}.${mac}`)).toBe(false); // extended expiry
    expect(verifyUnlock(SECRET, p, 'garbage')).toBe(false);
    expect(verifyUnlock(SECRET, p, '')).toBe(false);
  });

  it('rejects a cookie issued for another paste', () => {
    const other = paste({ id: 'zzz99999', passwordHash: p.passwordHash });
    expect(verifyUnlock(SECRET, p, issueUnlock(SECRET, other))).toBe(false);
  });

  it('stops working when the password changes or is removed', () => {
    const v = issueUnlock(SECRET, p);
    const changed = { ...p, passwordHash: p.passwordHash.replace('c2Fsd', 'c2FsZ') }; // new salt
    expect(verifyUnlock(SECRET, changed, v)).toBe(false);
    expect(verifyUnlock(SECRET, { ...p, passwordHash: '' }, v)).toBe(false);
  });

  it('rejects another secret and an expired value', () => {
    expect(verifyUnlock(Buffer.from('another-secret-another-secret-xx'), p, issueUnlock(SECRET, p))).toBe(false);
    const old = issueUnlock(SECRET, p, Date.now() - (UNLOCK_TTL_SECONDS + 5) * 1000);
    expect(verifyUnlock(SECRET, p, old)).toBe(false);
  });

  it('is read from the Cookie header by name, and set HttpOnly, Lax, path-scoped, 7 days', () => {
    const v = issueUnlock(SECRET, p);
    const req = (cookie: string) => new Request('http://test.local/x', { headers: { cookie } });
    expect(requestUnlocked(SECRET, p, req(`a=b; ${unlockCookieName(p.id)}=${v}`))).toBe(true);
    expect(requestUnlocked(SECRET, p, req(`${unlockCookieName('zzz99999')}=${v}`))).toBe(false);
    expect(unlockCookieOptions(p.id, true)).toMatchObject({ path: '/abc12345', maxAge: 604800, httpOnly: true, secure: true, sameSite: 'lax' });
    expect(unlockCookieOptions(p.id, false).secure).toBe(false);
  });
});

describe('guess limits', () => {
  /** Limits on a private in-memory database, so each test starts at zero. */
  const limits = (opts: Partial<GuessLimitOptions> = {}): GuessLimits => {
    const db = new Database(':memory:');
    guessLimitsUp(db);
    return new GuessLimits(db, { ...GUESS_LIMITS, ...opts });
  };

  it('tryPassword refuses without checking once the paste is at its limit, even the right password', async () => {
    const l = limits();
    const p = paste({ passwordHash: await hashPassword('right') });
    const t0 = Date.now();
    for (let i = 0; i < 10; i++) expect(await tryPassword(p, 'wrong', 'ip:1.2.3.4', l)).toEqual({ ok: false, status: 401, reason: 'wrong' });
    const r = await tryPassword(p, 'right', 'ip:1.2.3.4', l);
    const elapsedSec = Math.ceil((Date.now() - t0) / 1000);
    expect(r).toMatchObject({ ok: false, status: 429 });
    expect(!r.ok && r.status === 429 && r.retryAfter).toBeGreaterThanOrEqual(GUESS_LIMITS.windowSeconds - elapsedSec - 1);
    expect(!r.ok && r.status === 429 && r.retryAfter).toBeLessThanOrEqual(GUESS_LIMITS.windowSeconds);
    // The same client on another paste is not affected.
    expect((await tryPassword({ ...p, id: 'other123' }, 'right', 'ip:1.2.3.4', l)).ok).toBe(true);
  }, 20_000);

  it('11 wrong guesses on one paste from 11 addresses: the 11th is refused (paste#68)', async () => {
    const l = limits();
    const p = paste({ passwordHash: await hashPassword('right') });
    const results = [];
    for (let i = 1; i <= 11; i++) results.push(await tryPassword(p, 'wrong', `ip:198.51.100.${i}`, l));
    expect(results.map((r) => (r.ok ? 'ok' : r.status))).toEqual([...Array(10).fill(401), 429]);
    // A twelfth address, even with the right password, waits too.
    expect(await tryPassword(p, 'right', 'ip:198.51.100.12', l)).toMatchObject({ ok: false, status: 429 });
  }, 20_000);

  it('a simultaneous batch of wrong guesses is checked at most `perPaste` times (paste#15)', async () => {
    const l = limits();
    const p = paste({ passwordHash: await hashPassword('right') });
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => tryPassword(p, 'wrong', `ip:10.0.0.${i}`, l)));
    const checked = results.filter((r) => !r.ok && r.status === 401).length;
    const refused = results.filter((r) => !r.ok && r.status === 429).length;
    expect([checked, refused]).toEqual([10, 10]);
    expect((await tryPassword(p, 'right', 'ip:10.0.1.1', l)).ok).toBe(false);
  }, 20_000);

  it('mixed right and wrong guesses in one batch: admission is in arrival order, a right one clears the paste', async () => {
    const l = limits({ perPaste: 3 });
    const p = paste({ passwordHash: await hashPassword('right') });
    // Arrival order: wrong, wrong, right, wrong, wrong. The first three are admitted;
    // the right one succeeds whatever order the hashes finish in; the last two arrive
    // after the allowance was reserved and are refused without being checked.
    const batch = ['wrong', 'wrong', 'right', 'wrong', 'wrong'].map((pw) => tryPassword(p, pw, 'ip:1.2.3.4', l));
    const results = await Promise.all(batch);
    expect(results.map((r) => (r.ok ? 'ok' : r.status))).toEqual([401, 401, 'ok', 429, 429]);
    // The success cleared the paste's count: a later right guess is admitted again.
    expect((await tryPassword(p, 'right', 'ip:1.2.3.4', l)).ok).toBe(true);
  });

  it('counts IPv6 clients per /64 and signed-in callers per user', () => {
    expect(ipKey('203.0.113.7')).toBe('203.0.113.7');
    expect(ipKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(ipKey('2001:db8:1:2:bbbb:cccc:dddd:eeee')).toBe('2001:db8:1:2::/64');
    expect(ipKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(ipKey('::ffff:192.0.2.1')).toBe('::ffff:192.0.2.1');
    expect(clientKey(who('u1'), () => '1.1.1.1')).toBe('u:u1');
    expect(clientKey(anonymous(), () => '1.1.1.1')).toBe('ip:1.1.1.1');
    expect(clientKey(anonymous(), () => { throw new Error('no address'); })).toBe('ip:');
  });
});

describe('passwordGate', () => {
  it('lets unprotected pastes through untouched', async () => {
    expect(await passwordGate(paste(), { identity: anonymous(), secret: SECRET, offered: null, client: 'x' })).toEqual({ ok: true, via: 'none' });
  });

  it('owner and admins pass without the password; other users do not', async () => {
    newTestApp(); // the guess limits live in the app's database
    const p = paste({ passwordHash: await hashPassword('pw') });
    expect(bypassesPassword(p, who('owner'))).toBe(true);
    expect(bypassesPassword(p, who('admin', true))).toBe(true);
    expect(bypassesPassword(p, who('someone'))).toBe(false);
    expect(bypassesPassword({ ...p, ownerId: '' }, anonymous())).toBe(false); // owner-less: nobody owns it
    const g = (identity: Identity, offered: string | null, request?: Request) =>
      passwordGate(p, { identity, secret: SECRET, offered, request, client: 'c:' + identity.userId });
    expect((await g(who('owner'), null)).ok).toBe(true);
    expect((await g(who('admin', true), null)).ok).toBe(true);
    expect(await g(who('someone'), null)).toEqual({ ok: false, status: 401, reason: 'required' });
    expect(await g(anonymous(), '   ')).toEqual({ ok: false, status: 401, reason: 'required' });
    expect(await g(anonymous(), 'nope')).toEqual({ ok: false, status: 401, reason: 'wrong' });
    expect(await g(anonymous(), 'pw')).toEqual({ ok: true, via: 'password' });
    const cookie = `${unlockCookieName(p.id)}=${issueUnlock(SECRET, p)}`;
    expect(await g(anonymous(), null, new Request('http://t/x', { headers: { cookie } }))).toEqual({ ok: true, via: 'cookie' });
  });
});
