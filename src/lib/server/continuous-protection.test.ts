import Database from 'better-sqlite3';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runAdmin } from './admin-cli';
import { newObjectStore } from './storage/testutil';
import { DB_FILENAME, Store } from './storage/store';
import { migrateObjects } from './storage/migrate';

async function check(dir: string, mode = 's3') {
  const out: string[] = [];
  const code = await runAdmin(['continuous-protection', '-data-dir', dir], {
    env: { OBJECT_STORE: mode }, stdout: { write: (s) => void out.push(s) }, stderr: { write: (s) => void out.push(s) },
  });
  return { code, out: out.join('') };
}

describe('continuous protection readiness', () => {
  it('reports every fs kind and attachment; all s3 is complete; rollback invalidates readiness immediately', async () => {
    const { s, mem, dir } = newObjectStore();
    for (const [id, kind] of [['txtfs001', 'text'], ['imgfs001', 'image'], ['vidfs001', 'video'], ['filefs01', 'file']] as const) {
      const w = s.putBlob(id, 'body');
      s.createPaste({ id, kind, blobRef: w.ref, size: w.size, storage: w.storage });
    }
    const w = await s.writePasteBytes('txts3001', 'text', 'bucket text');
    s.createPaste({ id: 'txts3001', kind: 'text', blobRef: w.ref, size: w.size, storage: w.storage });
    const legacy = Store.open(dir, { objects: mem, writeToObjects: false });
    legacy.addAttachment('txtfs001', 'a.txt', 'text/plain', 'A');
    legacy.close();
    const db = new Database(path.join(dir, DB_FILENAME), { readonly: true });
    const before = db.prepare('SELECT * FROM pastes ORDER BY id').all();
    const calls = [...mem.calls];
    expect(await check(dir)).toEqual({ code: 1, out: 'INCOMPLETE object_store=s3 fs text=1 non-text=3 attachments=1\n' });
    expect(db.prepare('SELECT * FROM pastes ORDER BY id').all()).toEqual(before);
    expect(mem.calls).toEqual(calls);
    // Readiness uses metadata only; object integrity is verify-restore's job.
    await migrateObjects(s, mem, { apply: true, includeText: true, removeLocal: false, out: () => {} });
    expect(await check(dir)).toEqual({ code: 0, out: 'COMPLETE object_store=s3 fs text=0 non-text=0 attachments=0\n' });
    expect(await check(dir, 'fs')).toEqual({ code: 1, out: 'INCOMPLETE object_store=fs fs text=0 non-text=0 attachments=0\n' });
    const rollback = Store.open(dir, { objects: mem, writeToObjects: false });
    const rolled = await rollback.writePasteBytes('rollback', 'text', 'new text after rollback');
    rollback.createPaste({ id: 'rollback', kind: 'text', blobRef: rolled.ref, size: rolled.size, storage: rolled.storage });
    rollback.close();
    expect(await check(dir, 'fs')).toEqual({ code: 1, out: 'INCOMPLETE object_store=fs fs text=1 non-text=0 attachments=0\n' });
    expect((await check(dir)).code).toBe(1);
    db.close();
  });
});
