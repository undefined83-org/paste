// The conversions table, generalised for the conversion engine (paste#37).
//
// paste#9 keyed one H.264 copy per source version: PRIMARY KEY (paste_id, name, blob_ref).
// The engine converts one version to several targets (an MP3 and an H.264 copy of the same
// video), each a job with an id, options, an owner, a place in the queue and a lease a worker
// holds while it runs it. SQLite cannot change a primary key in place, so `conversionsUp`
// rebuilds the table, copying every row; old rows become target 'h264' jobs.
//
// Older code upserts with ON CONFLICT (paste_id, name, blob_ref), which the new key does not
// satisfy, so a downgrade needs `conversionsDown` first (paste-admin revert-conversions, app
// stopped). Down deletes nothing: it rebuilds the old table from the H.264 rows and parks the
// whole engine table as `conversions_parked`; the next up merges it back, keeping any H.264
// row the older code changed meanwhile. Both directions are transactional and idempotent.
import type Database from 'better-sqlite3';

/** The table as paste#9 created it; also what `conversionsDown` restores. */
export const CONVERSIONS_V1 = `CREATE TABLE IF NOT EXISTS conversions (
    paste_id   TEXT NOT NULL,
    name       TEXT NOT NULL DEFAULT '',
    blob_ref   TEXT NOT NULL,
    status     TEXT NOT NULL,
    progress   INTEGER NOT NULL DEFAULT 0,
    out_name   TEXT NOT NULL,
    error      TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (paste_id, name, blob_ref),
    FOREIGN KEY (paste_id) REFERENCES pastes(id) ON DELETE CASCADE
)`;

function v2(table: string): string {
  return `CREATE TABLE ${table} (
    id            TEXT NOT NULL UNIQUE,
    paste_id      TEXT NOT NULL,
    name          TEXT NOT NULL DEFAULT '',
    blob_ref      TEXT NOT NULL,
    target        TEXT NOT NULL DEFAULT 'h264',
    options       TEXT NOT NULL DEFAULT '{}',
    source_format TEXT NOT NULL DEFAULT 'video',
    owner_id      TEXT NOT NULL DEFAULT '',
    status        TEXT NOT NULL,
    progress      INTEGER NOT NULL DEFAULT 0,
    out_name      TEXT NOT NULL,
    out_size      INTEGER,
    out_meta      TEXT,
    error         TEXT,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    queued_at     INTEGER NOT NULL DEFAULT 0,
    started_at    INTEGER,
    ended_at      INTEGER,
    lease_owner   TEXT,
    lease_until   INTEGER,
    PRIMARY KEY (paste_id, name, blob_ref, target),
    FOREIGN KEY (paste_id) REFERENCES pastes(id) ON DELETE CASCADE
)`;
}

const V2_COLS =
  'id, paste_id, name, blob_ref, target, options, source_format, owner_id, status, progress, ' +
  'out_name, out_size, out_meta, error, created_at, updated_at, queued_at, started_at, ended_at, lease_owner, lease_until';

const columns = (db: Database.Database, table: string): Set<string> =>
  new Set((db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as { name: string }[]).map((c) => c.name));
const tableExists = (db: Database.Database, table: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;

const INDEXES = [
  // The queue: claim the oldest queued job, list what runs and what ended lately.
  'CREATE INDEX IF NOT EXISTS idx_conversions_queue ON conversions(status, queued_at)',
  // The per-user cap counts a user's queued and running jobs.
  'CREATE INDEX IF NOT EXISTS idx_conversions_owner ON conversions(owner_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_conversions_ended ON conversions(ended_at) WHERE ended_at IS NOT NULL',
];

/** What a job's status and error read as in the paste#9 table: it has no 'cancelled'. */
const DOWN_STATUS = (t: string) => `(CASE ${t}.status WHEN 'cancelled' THEN 'failed' ELSE ${t}.status END)`;
const DOWN_ERROR = (t: string) => `(CASE ${t}.status WHEN 'cancelled' THEN COALESCE(${t}.error, 'cancelled') ELSE ${t}.error END)`;

const INDEX_NAMES = INDEXES.map((sql) => /EXISTS (\w+)/.exec(sql)![1]);
const upToDate = (db: Database.Database): boolean =>
  tableExists(db, 'conversions') && columns(db, 'conversions').has('target') && !tableExists(db, 'conversions_parked') &&
  INDEX_NAMES.every((n) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(n) !== undefined);

/** Rebuilds a paste#9 conversions table as the engine's; merges a parked one back. */
export function conversionsUp(db: Database.Database): void {
  // A reopen stays a reader. Anything to change takes the write lock before reading: the app and
  // the worker start together, and a deferred transaction that read the old schema fails with
  // SQLITE_BUSY_SNAPSHOT once the other process has committed the rebuild or an index.
  if (upToDate(db)) return;
  db.transaction(() => {
    if (!tableExists(db, 'conversions')) db.exec(CONVERSIONS_V1);
    if (columns(db, 'conversions').has('target')) {
      for (const sql of INDEXES) db.exec(sql);
      return;
    }
    db.exec(v2('conversions_v2'));
    if (tableExists(db, 'conversions_parked')) {
      db.exec(`INSERT INTO conversions_v2 (${V2_COLS}) SELECT ${V2_COLS} FROM conversions_parked`);
    }
    // Every paste#9 row becomes an H.264 job. A row the older code changed after the downgrade
    // wins; an untouched one keeps its parked state. "Changed" = it differs from what
    // conversionsDown made of the parked row (updated_at has whole seconds, so the older code can
    // change a row without moving it).
    db.exec(`INSERT INTO conversions_v2 (id, paste_id, name, blob_ref, target, options, source_format, owner_id, status,
        progress, out_name, error, created_at, updated_at, queued_at, ended_at)
      SELECT lower(hex(randomblob(8))), c.paste_id, c.name, c.blob_ref, 'h264', '{}', 'video', COALESCE(p.owner_id, ''), c.status,
        c.progress, c.out_name, c.error, c.created_at, c.updated_at, c.created_at * 1000,
        CASE WHEN c.status IN ('done', 'failed') THEN c.updated_at * 1000 END
      FROM conversions c LEFT JOIN pastes p ON p.id = c.paste_id WHERE true
      ON CONFLICT (paste_id, name, blob_ref, target) DO UPDATE SET
        status = excluded.status, progress = excluded.progress, out_name = excluded.out_name, error = excluded.error,
        updated_at = excluded.updated_at, ended_at = excluded.ended_at, lease_owner = NULL, lease_until = NULL
      WHERE excluded.status IS NOT ${DOWN_STATUS('conversions_v2')} OR excluded.error IS NOT ${DOWN_ERROR('conversions_v2')}
        OR excluded.progress IS NOT conversions_v2.progress OR excluded.out_name IS NOT conversions_v2.out_name
        OR excluded.updated_at IS NOT conversions_v2.updated_at OR excluded.created_at IS NOT conversions_v2.created_at`);
    db.exec('DROP TABLE conversions');
    if (tableExists(db, 'conversions_parked')) db.exec('DROP TABLE conversions_parked');
    db.exec('ALTER TABLE conversions_v2 RENAME TO conversions');
    for (const sql of INDEXES) db.exec(sql);
  }).immediate();
}

/**
 * Run with the app stopped, before installing a build older than paste#37. Restores the
 * paste#9 table from the H.264 jobs (a cancelled one reads as failed, which older code knows)
 * and parks the engine table, every row of it, as `conversions_parked`.
 */
export function conversionsDown(db: Database.Database): void {
  db.transaction(() => {
    if (!tableExists(db, 'conversions') || !columns(db, 'conversions').has('target')) return;
    db.exec(CONVERSIONS_V1.replace('IF NOT EXISTS conversions', 'conversions_v1'));
    db.exec(`INSERT INTO conversions_v1 (paste_id, name, blob_ref, status, progress, out_name, error, created_at, updated_at)
      SELECT paste_id, name, blob_ref, ${DOWN_STATUS('conversions')}, progress, out_name, ${DOWN_ERROR('conversions')}, created_at, updated_at
      FROM conversions WHERE target = 'h264'`);
    if (tableExists(db, 'conversions_parked')) db.exec('DROP TABLE conversions_parked');
    for (const idx of ['idx_conversions_queue', 'idx_conversions_owner', 'idx_conversions_ended']) db.exec(`DROP INDEX IF EXISTS ${idx}`);
    db.exec('ALTER TABLE conversions RENAME TO conversions_parked');
    db.exec('ALTER TABLE conversions_v1 RENAME TO conversions');
  })();
}
