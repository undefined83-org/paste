import type Database from 'better-sqlite3';

const policyColumns = (db: Database.Database): Set<string> =>
  new Set((db.prepare('PRAGMA table_info(api_tokens)').all() as { name: string }[]).map(c => c.name));

/** Additive, transactional and idempotent. Old rows retain unrestricted, permanent access. */
export function tokenPolicyUp(db: Database.Database): void {
  // A reopen stays a reader. When a column is missing, take the write lock before reading: the
  // app and the worker start together, and a deferred transaction that read the old schema
  // fails with SQLITE_BUSY_SNAPSHOT once the other process has committed the columns.
  const before = policyColumns(db);
  if (before.has('expires_at') && before.has('scopes')) return;
  db.transaction(() => {
    const cols = policyColumns(db);
    if (!cols.has('expires_at')) db.exec('ALTER TABLE api_tokens ADD COLUMN expires_at INTEGER');
    if (!cols.has('scopes')) db.exec(`ALTER TABLE api_tokens ADD COLUMN scopes TEXT NOT NULL DEFAULT '["read","write"]'`);
  }).immediate();
}

/**
 * Run with the app stopped. Removes policy only; hashes, users and usage survive, except
 * provisioning tokens, which are deleted: without the scopes column they would come back as
 * read/write tokens. Returns how many were deleted.
 */
export function tokenPolicyDown(db: Database.Database): number {
  return db.transaction(() => {
    const cols = new Set((db.prepare('PRAGMA table_info(api_tokens)').all() as { name: string }[]).map(c => c.name));
    let deleted = 0;
    if (cols.has('scopes')) {
      // Any stored form that names the scope goes: the text as written, and what it decodes to.
      const drop = db.prepare('DELETE FROM api_tokens WHERE hash = ?');
      for (const row of db.prepare('SELECT hash, scopes FROM api_tokens').all() as { hash: string; scopes: string }[]) {
        let decoded = '';
        try { decoded = JSON.stringify(JSON.parse(row.scopes)); } catch { /* not JSON: the text decides */ }
        if (row.scopes.includes('provision') || decoded.includes('provision')) deleted += drop.run(row.hash).changes;
      }
      db.exec('ALTER TABLE api_tokens DROP COLUMN scopes');
    }
    if (cols.has('expires_at')) db.exec('ALTER TABLE api_tokens DROP COLUMN expires_at');
    return deleted;
  })();
}
