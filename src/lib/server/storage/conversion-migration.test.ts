import Database from 'better-sqlite3';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONVERSIONS_V1, conversionsDown, conversionsUp } from './conversion-migration';
import { DB_FILENAME, Store } from '.';
import { tempDir } from './testutil';

// A paste#9 database: two pastes, three H.264 rows in each paste#9 state.
function v1(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`CREATE TABLE pastes(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL DEFAULT '');
    INSERT INTO pastes VALUES ('vid00001', 'local:alice'), ('vid00002', 'local:bob');`);
  db.exec(CONVERSIONS_V1);
  const ins = db.prepare('INSERT INTO conversions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  ins.run('vid00001', '', 'vid00001.aa', 'done', 100, 'clip.h264.mp4', null, 100, 200);
  ins.run('vid00001', 'b.mov', 'vid00001.bb', 'failed', 0, 'b.h264.mp4', 'Conversion failed: boom', 110, 210);
  ins.run('vid00002', '', 'vid00002.cc', 'queued', 0, 'x.h264.mp4', null, 120, 120);
  return db;
}
const rows = (db: Database.Database, sql = 'SELECT * FROM conversions ORDER BY paste_id, name') => db.prepare(sql).all();
const shape = (db: Database.Database, t = 'conversions') => ({
  columns: db.prepare(`PRAGMA table_info(${t})`).all(),
  fks: db.prepare(`PRAGMA foreign_key_list(${t})`).all(),
  indexes: db.prepare(`PRAGMA index_list(${t})`).all(),
});
const tables = (db: Database.Database) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'conversions%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);

describe('conversions migration (paste#37)', () => {
  it('up keeps every paste#9 row as an H.264 job; down restores the table exactly; both idempotent', () => {
    const db = v1();
    try {
      const before = rows(db);
      const v1Shape = shape(db);
      conversionsUp(db);
      conversionsUp(db);
      expect(tables(db)).toEqual(['conversions']);
      const up = rows(db, 'SELECT paste_id, name, blob_ref, target, owner_id, status, out_name, error, queued_at, ended_at, lease_owner, length(id) AS idlen FROM conversions ORDER BY paste_id, name');
      expect(up).toEqual([
        { paste_id: 'vid00001', name: '', blob_ref: 'vid00001.aa', target: 'h264', owner_id: 'local:alice', status: 'done', out_name: 'clip.h264.mp4', error: null, queued_at: 100_000, ended_at: 200_000, lease_owner: null, idlen: 16 },
        { paste_id: 'vid00001', name: 'b.mov', blob_ref: 'vid00001.bb', target: 'h264', owner_id: 'local:alice', status: 'failed', out_name: 'b.h264.mp4', error: 'Conversion failed: boom', queued_at: 110_000, ended_at: 210_000, lease_owner: null, idlen: 16 },
        { paste_id: 'vid00002', name: '', blob_ref: 'vid00002.cc', target: 'h264', owner_id: 'local:bob', status: 'queued', out_name: 'x.h264.mp4', error: null, queued_at: 120_000, ended_at: null, lease_owner: null, idlen: 16 },
      ]);
      expect((shape(db).indexes as { name: string }[]).map((i) => i.name).sort()).toEqual(
        ['idx_conversions_ended', 'idx_conversions_owner', 'idx_conversions_queue', 'sqlite_autoindex_conversions_1', 'sqlite_autoindex_conversions_2'],
      );
      expect(shape(db).fks).toEqual(v1Shape.fks);
      // The engine's rows: an MP3 of the same version (a second target), and a cancelled H.264 job.
      db.prepare(`INSERT INTO conversions (id, paste_id, name, blob_ref, target, status, out_name, created_at, updated_at, queued_at)
        VALUES ('mp3job0000000001', 'vid00001', '', 'vid00001.aa', 'mp3', 'done', 'clip.mp3', 300, 300, 300000)`).run();
      db.prepare("UPDATE conversions SET status = 'cancelled', updated_at = 130 WHERE paste_id = 'vid00002'").run();

      conversionsDown(db);
      conversionsDown(db);
      expect(tables(db)).toEqual(['conversions', 'conversions_parked']);
      expect(shape(db)).toEqual(v1Shape);
      // paste#9 rows as they were, the cancelled job as paste#9's failed; nothing deleted.
      expect(rows(db)).toEqual([
        before[0], before[1],
        { ...(before[2] as object), status: 'failed', error: 'cancelled', updated_at: 130 },
      ]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM conversions_parked').get()).toEqual({ n: 4 });

      // Older code runs meanwhile: it retries the cancelled one and adds a row.
      db.prepare("UPDATE conversions SET status = 'done', progress = 100, error = NULL, updated_at = 500 WHERE paste_id = 'vid00002'").run();
      db.prepare("INSERT INTO conversions VALUES ('vid00002', 'c.mkv', 'vid00002.dd', 'queued', 0, 'c.h264.mp4', NULL, 510, 510)").run();

      conversionsUp(db);
      expect(tables(db)).toEqual(['conversions']);
      const back = rows(db, 'SELECT paste_id, name, target, status, updated_at, id FROM conversions ORDER BY paste_id, name, target') as Record<string, unknown>[];
      expect(back.map(({ id: _id, ...r }) => r)).toEqual([
        { paste_id: 'vid00001', name: '', target: 'h264', status: 'done', updated_at: 200 },
        { paste_id: 'vid00001', name: '', target: 'mp3', status: 'done', updated_at: 300 },
        { paste_id: 'vid00001', name: 'b.mov', target: 'h264', status: 'failed', updated_at: 210 },
        { paste_id: 'vid00002', name: '', target: 'h264', status: 'done', updated_at: 500 },
        { paste_id: 'vid00002', name: 'c.mkv', target: 'h264', status: 'queued', updated_at: 510 },
      ]);
      // Parked rows keep their job ids across the round trip.
      expect(back[1].id).toBe('mp3job0000000001');
      expect(up.length + 2).toBe(back.length);
      // The cascade still holds.
      db.prepare("DELETE FROM pastes WHERE id = 'vid00002'").run();
      expect(db.prepare('SELECT COUNT(*) AS n FROM conversions').get()).toEqual({ n: 3 });
    } finally {
      db.close();
    }
  });

  it('a change the older code makes within the same second still wins; untouched parked states stay', () => {
    const db = v1();
    try {
      conversionsUp(db);
      // Engine-only states: a cancelled job (reads as failed below) and a failed one.
      db.prepare("UPDATE conversions SET status = 'cancelled', error = NULL, updated_at = 400 WHERE paste_id = 'vid00002'").run();
      db.prepare("UPDATE conversions SET updated_at = 410 WHERE name = 'b.mov'").run();
      conversionsDown(db);
      // The older code retries b.mov and finishes it in the same second the row last changed.
      db.prepare("UPDATE conversions SET status = 'done', progress = 100, error = NULL WHERE name = 'b.mov'").run();
      conversionsUp(db);
      const back = rows(db, 'SELECT paste_id, name, status, progress, error, updated_at FROM conversions ORDER BY paste_id, name');
      expect(back).toEqual([
        { paste_id: 'vid00001', name: '', status: 'done', progress: 100, error: null, updated_at: 200 },
        { paste_id: 'vid00001', name: 'b.mov', status: 'done', progress: 100, error: null, updated_at: 410 },
        // Untouched: still cancelled, not the "failed" the downgrade showed the older code.
        { paste_id: 'vid00002', name: '', status: 'cancelled', progress: 0, error: null, updated_at: 400 },
      ]);
    } finally {
      db.close();
    }
  });

  it('a store opened on a downgraded database migrates it back with its rows', () => {
    const dir = tempDir();
    const s = Store.open(dir);
    s.upsertUser({ id: 'local:alice', username: 'alice' });
    const blob = s.putBlob('vid00009', 'H-video');
    s.createPaste({ id: 'vid00009', kind: 'video', filename: 'a.mp4', contentType: 'video/mp4', size: blob.size, blobRef: blob.ref, ownerId: 'local:alice', visibility: 'unlisted' });
    const now = new Date(1_700_000_000_000);
    s.putConversion({ id: 'pngjob0000000001', pasteId: 'vid00009', name: '', blobRef: blob.ref, target: 'gif', sourceFormat: 'mp4', status: 'done', progress: 100, outName: 'a.gif', createdAt: now, updatedAt: now });
    s.putConversion({ pasteId: 'vid00009', name: '', blobRef: blob.ref, status: 'done', progress: 100, outName: 'a.h264.mp4', createdAt: now, updatedAt: now });
    s.close();
    const db = new Database(path.join(dir, DB_FILENAME));
    conversionsDown(db);
    expect(db.prepare('SELECT paste_id, status, out_name FROM conversions').all()).toEqual([{ paste_id: 'vid00009', status: 'done', out_name: 'a.h264.mp4' }]);
    db.close();
    const again = Store.open(dir);
    try {
      expect(again.listJobs('vid00009').map((j) => [j.target, j.outName, j.ownerId]).sort()).toEqual([
        ['gif', 'a.gif', 'local:alice'], ['h264', 'a.h264.mp4', 'local:alice'],
      ]);
      expect(again.getJob('pngjob0000000001')?.sourceFormat).toBe('mp4');
    } finally {
      again.close();
    }
  });
});
