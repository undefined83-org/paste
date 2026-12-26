import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { tokenPolicyUp, tokenPolicyDown } from './token-migration';

describe('token policy migration', () => {
  it('up/down/up preserves legacy rows, hashes, usage, index and foreign keys', () => {
    const db = new Database(':memory:');
    try {
      db.pragma('foreign_keys = ON');
      db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY);
        INSERT INTO users VALUES ('synthetic');
        CREATE TABLE api_tokens(hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, created_at INTEGER NOT NULL, last_used INTEGER,
          FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE);
        CREATE INDEX idx_tokens_user ON api_tokens(user_id);
        INSERT INTO api_tokens VALUES ('synthetic-hash', 'synthetic', 'legacy', 123, 456);`);
      const before = db.prepare('SELECT * FROM api_tokens').all();
      const columns = db.prepare('PRAGMA table_info(api_tokens)').all();
      const fks = db.prepare('PRAGMA foreign_key_list(api_tokens)').all();
      const indexes = db.prepare('PRAGMA index_list(api_tokens)').all();
      tokenPolicyUp(db);
      tokenPolicyUp(db);
      expect(db.prepare('SELECT * FROM api_tokens').get()).toEqual({ ...(before[0] as object), expires_at: null, scopes: '["read","write"]' });
      db.prepare('INSERT INTO api_tokens VALUES (?, ?, ?, ?, ?, ?, ?)').run('second-hash', 'synthetic', 'new', 789, null, 999, '["read"]');
      // A provisioning token would come back as a read/write token, so the rollback deletes it.
      db.prepare('INSERT INTO api_tokens VALUES (?, ?, ?, ?, ?, ?, ?)').run('provision-hash', 'synthetic', 'prov', 789, null, null, '["provision"]');
      db.prepare('INSERT INTO api_tokens VALUES (?, ?, ?, ?, ?, ?, ?)').run('provision-hash-2', 'synthetic', 'prov', 789, null, null, '"provision"');
      // An escaped spelling decodes to the same scope and goes too, and so does text that is not JSON.
      db.prepare('INSERT INTO api_tokens VALUES (?, ?, ?, ?, ?, ?, ?)').run('provision-hash-3', 'synthetic', 'prov', 789, null, null, '["provi\\u0073ion"]');
      db.prepare('INSERT INTO api_tokens VALUES (?, ?, ?, ?, ?, ?, ?)').run('provision-hash-4', 'synthetic', 'prov', 789, null, null, '[provision');
      expect(tokenPolicyDown(db)).toBe(4);
      expect(tokenPolicyDown(db)).toBe(0);
      expect(db.prepare('SELECT * FROM api_tokens WHERE hash = ?').all('synthetic-hash')).toEqual(before);
      expect(db.prepare('PRAGMA table_info(api_tokens)').all()).toEqual(columns);
      expect(db.prepare('PRAGMA foreign_key_list(api_tokens)').all()).toEqual(fks);
      expect(db.prepare('PRAGMA index_list(api_tokens)').all()).toEqual(indexes);
      expect(db.prepare('SELECT COUNT(*) AS n FROM api_tokens').get()).toEqual({ n: 2 });
      tokenPolicyUp(db);
      expect(db.prepare('SELECT expires_at, scopes FROM api_tokens').all()).toEqual([
        { expires_at: null, scopes: '["read","write"]' }, { expires_at: null, scopes: '["read","write"]' },
      ]);
      db.prepare('DELETE FROM users').run();
      expect(db.prepare('SELECT COUNT(*) AS n FROM api_tokens').get()).toEqual({ n: 0 });
    } finally { db.close(); }
  });
});
