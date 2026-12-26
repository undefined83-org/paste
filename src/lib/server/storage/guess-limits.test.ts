// paste#68: password guess limits on Paste's SQLite (rate-limiter-flexible).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GUESS_LIMITS, GUESS_LIMITS_TABLE, GuessLimits, guessLimitsUp, type GuessLimitOptions } from './guess-limits';
import { Store } from './store';

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function limits(opts: Partial<GuessLimitOptions> = {}): { l: GuessLimits; db: Database.Database } {
  const db = new Database(':memory:');
  guessLimitsUp(db);
  return { l: new GuessLimits(db, { ...GUESS_LIMITS, ...opts }), db };
}

/** Seconds to wait, 0 = admitted. */
const wait = async (l: GuessLimits, pasteId: string, client: string) => (await l.admit(pasteId, client)).wait;

const points = (db: Database.Database, key: string) =>
  db.prepare(`SELECT points FROM ${GUESS_LIMITS_TABLE} WHERE key = ?`).pluck().get(key) as number | undefined;

describe('GuessLimits', () => {
  it('limits one client across pastes, and a client refusal does not count against the paste', async () => {
    const { l, db } = limits({ perClient: 3 });
    for (let i = 0; i < 3; i++) expect(await wait(l, 'p' + i, 'ip:1.2.3.4')).toBe(0);
    expect(await wait(l, 'p9', 'ip:1.2.3.4')).toBe(900);
    expect(points(db, "guess-paste:p9")).toBeUndefined();
    expect(await wait(l, 'p9', 'ip:5.6.7.8')).toBe(0); // another client
  });

  it('a client over its own limit never fills a paste, even with concurrent guesses (review of !131)', async () => {
    const { l, db } = limits({ perClient: 3 });
    for (let i = 0; i < 3; i++) await wait(l, 'p' + i, 'ip:bad');
    const results = await Promise.all(Array.from({ length: 20 }, () => wait(l, 'fresh', 'ip:bad')));
    expect(results.every((w) => w > 0)).toBe(true);
    expect(points(db, 'guess-paste:fresh')).toBeUndefined();
    expect(await wait(l, 'fresh', 'ip:good')).toBe(0);
  });

  it('a success that lands after its window ended leaves the new windows alone (review of !131)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_800_000_000_000);
    const { l, db } = limits({ perClient: 3 });
    const old = await l.admit('p', 'ip:c');
    if (!('ticket' in old)) throw new Error('refused');
    vi.setSystemTime(1_800_000_000_000 + 15 * 60_000 + 1);
    for (let i = 0; i < 3; i++) await wait(l, 'q' + i, 'ip:c'); // a new, full client window
    await wait(l, 'p', 'ip:other'); // a new paste window
    l.succeeded(old.ticket);
    expect(await wait(l, 'q9', 'ip:c')).toBeGreaterThan(0);
    expect(points(db, 'guess-paste:p')).toBe(1);
  });

  it('a right password deletes the paste count and gives the client its guess back', async () => {
    const { l, db } = limits();
    await l.admit('p', 'ip:a');
    const r = await l.admit('p', 'ip:b');
    if (!('ticket' in r)) throw new Error('refused');
    l.succeeded(r.ticket);
    expect(points(db, 'guess-paste:p')).toBeUndefined();
    expect(points(db, 'guess-client:ip:b')).toBe(0);
    expect(points(db, 'guess-client:ip:a')).toBe(1);
  });

  it('a flood of 20,000 other keys leaves a refused key refused, until its window ends (rule 8)', { timeout: 60_000 }, async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_800_000_000_000);
    const { l } = limits();
    for (let i = 0; i < 10; i++) await wait(l, 'target', `ip:10.0.0.${i}`);
    expect(await wait(l, 'target', 'ip:10.0.1.1')).toBeGreaterThan(0);
    for (let i = 0; i < 20_000; i++) expect(await wait(l, 'p' + i, `ip:172.16.${i >> 8}.${i & 255}`)).toBe(0);
    expect(await wait(l, 'target', 'ip:10.0.1.2')).toBe(900);
    // Nothing was evicted to make room: every key the flood made is still counted.
    expect(l.size).toBe(1 + 10 + 2 + 2 * 20_000);

    vi.setSystemTime(1_800_000_000_000 + 15 * 60_000 + 1);
    expect(await wait(l, 'target', 'ip:10.0.1.3')).toBe(0);
    // prune() deletes the ended windows only; the target's new window stays.
    expect(l.prune()).toBe(10 + 2 + 2 * 20_000);
    expect(l.size).toBe(2);
  });

  it('counts are shared by every process on the data volume and survive a restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-guess-'));
    dirs.push(dir);
    const a = Store.open(dir);
    const b = Store.open(dir); // a second process on the same file
    try {
      for (let i = 0; i < 5; i++) await wait(a.guesses, 'p', `ip:${i}`);
      for (let i = 5; i < 10; i++) await wait(b.guesses, 'p', `ip:${i}`);
      expect(await wait(a.guesses, 'p', 'ip:x')).toBeGreaterThan(0);
    } finally {
      a.close();
      b.close();
    }
    const c = Store.open(dir);
    try {
      expect(await wait(c.guesses, 'p', 'ip:y')).toBeGreaterThan(0);
    } finally {
      c.close();
    }
  });

  it('a database failure is an error, never an admission', async () => {
    const { l, db } = limits();
    db.close();
    await expect(l.admit('p', 'ip:a')).rejects.toThrow();
  });
});
