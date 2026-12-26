// The app and the worker open the same database at the same moment after a release. Each
// migration is run here on one connection while a second connection runs it too, at every
// point where the first one reads the schema.
import Database from 'better-sqlite3';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONVERSIONS_V1, conversionsUp } from './conversion-migration';
import { tokenPolicyUp } from './token-migration';
import { tempDir } from './testutil';

function pair(schema: string): [Database.Database, Database.Database] {
  const file = path.join(tempDir(), 'race.sqlite');
  const open = () => {
    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.pragma('busy_timeout = 0');
    return db;
  };
  const a = open();
  a.exec(schema);
  return [a, open()];
}

/** Runs `other` right after the nth schema read of `db`; says whether that read happened. */
function afterRead(db: Database.Database, nth: number, other: () => void): () => boolean {
  const prepare = db.prepare.bind(db);
  let seen = 0;
  const hook = <T,>(read: () => T): T => {
    const out = read();
    if (++seen === nth) {
      try {
        other();
      } catch (e) {
        // The first connection already holds the write lock: the other process waits its turn.
        if ((e as { code?: string }).code !== 'SQLITE_BUSY') throw e;
      }
    }
    return out;
  };
  db.prepare = ((sql: string) => {
    const stmt = prepare(sql);
    if (!/table_info|sqlite_master/.test(sql)) return stmt;
    return { all: (...p: unknown[]) => hook(() => stmt.all(...p)), get: (...p: unknown[]) => hook(() => stmt.get(...p)) };
  }) as typeof db.prepare;
  return () => seen >= nth;
}

const names = (db: Database.Database, sql: string) => (db.prepare(sql).all() as { name: string }[]).map((r) => r.name).sort();

describe('two processes migrating the same database at start-up', () => {
  it.each([1, 2])('token policy columns: the other process migrates after schema read %i', (nth) => {
    const [a, b] = pair('CREATE TABLE api_tokens(hash TEXT PRIMARY KEY, user_id TEXT NOT NULL)');
    try {
      const reached = afterRead(a, nth, () => tokenPolicyUp(b));
      expect(() => tokenPolicyUp(a)).not.toThrow();
      expect(reached()).toBe(true);
      tokenPolicyUp(b);
      expect(names(b, 'PRAGMA table_info(api_tokens)')).toEqual(['expires_at', 'hash', 'scopes', 'user_id']);
    } finally {
      a.close();
      b.close();
    }
  });

  it.each([1, 2, 3, 4])('conversions rebuild: the other process migrates after schema read %i', (nth) => {
    const [a, b] = pair(`CREATE TABLE pastes(id TEXT PRIMARY KEY, owner_id TEXT);
      INSERT INTO pastes VALUES ('vid00001', 'local:alice');
      ${CONVERSIONS_V1};
      INSERT INTO conversions VALUES ('vid00001', '', 'ref', 'done', 100, 'clip.h264.mp4', NULL, 1, 2);`);
    try {
      const reached = afterRead(a, nth, () => conversionsUp(b));
      expect(() => conversionsUp(a)).not.toThrow();
      expect(reached()).toBe(true);
      conversionsUp(b);
      expect(b.prepare('SELECT paste_id, target, status, owner_id FROM conversions').all()).toEqual([
        { paste_id: 'vid00001', target: 'h264', status: 'done', owner_id: 'local:alice' },
      ]);
      expect(names(b, "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_conversions_%'")).toEqual([
        'idx_conversions_ended', 'idx_conversions_owner', 'idx_conversions_queue',
      ]);
    } finally {
      a.close();
      b.close();
    }
  });

  it('conversions indexes: the other process creates a missing index first', () => {
    const [a, b] = pair(`CREATE TABLE pastes(id TEXT PRIMARY KEY, owner_id TEXT); ${CONVERSIONS_V1};`);
    try {
      conversionsUp(a);
      a.exec('DROP INDEX idx_conversions_owner');
      const reached = afterRead(a, 5, () => conversionsUp(b));
      expect(() => conversionsUp(a)).not.toThrow();
      expect(reached()).toBe(true);
      expect(names(b, "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_conversions_%'")).toHaveLength(3);
    } finally {
      a.close();
      b.close();
    }
  });
});
