import type Database from 'better-sqlite3';

/** Additive and idempotent. Existing pastes remain off. */
export function livePagesUp(db: Database.Database): void {
  const existing = db.prepare('PRAGMA table_info(pastes)').all() as { name: string }[];
  const settings = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'live_page_settings'").get();
  // Reopens must remain readers: a deferred read-to-write upgrade can fail
  // immediately under WAL when the restore verifier races another writer.
  if (existing.some(c => c.name === 'live') && settings && db.prepare('SELECT 1 FROM live_page_settings WHERE id = 1').get()) return;
  db.transaction(() => {
    const cols = db.prepare('PRAGMA table_info(pastes)').all() as { name: string }[];
    if (!cols.some(c => c.name === 'live')) db.exec('ALTER TABLE pastes ADD COLUMN live INTEGER NOT NULL DEFAULT 0');
    db.exec(
      'CREATE TABLE IF NOT EXISTS live_page_settings (' +
        'id INTEGER PRIMARY KEY CHECK (id = 1), ' +
        'enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)))',
    );
    db.exec('INSERT OR IGNORE INTO live_page_settings(id, enabled) VALUES (1, 1)');
  }).immediate();
}

/** App stopped. Content, ownership and blob references survive. */
export function livePagesDown(db: Database.Database): void {
  db.transaction(() => {
    db.exec('DROP TABLE IF EXISTS live_page_settings');
    const cols = db.prepare('PRAGMA table_info(pastes)').all() as { name: string }[];
    if (cols.some(c => c.name === 'live')) db.exec('ALTER TABLE pastes DROP COLUMN live');
  })();
}
