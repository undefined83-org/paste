// paste#6 with the object store: an online backup taken while writers edit,
// replace and delete, then an isolated restore of that copy. The database is
// copied with SQLite's online backup while the writers run; they keep going
// afterwards, so rows in the copy name objects the live bucket has since
// deleted. A versioned bucket still holds them, and verify-restore
// -restore-objects brings them back.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { pasteObjectKey } from './storage/objects';
import { MemoryObjectStore, NotFoundError, Store, readAllStream, type Paste } from './storage';
import { DB_FILENAME } from './storage/store';
import { runVerifyRestore } from './verify-cli';

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

async function createImage(store: Store, id: string, body: string, kind: Paste['kind'] = 'image'): Promise<void> {
  const w = await store.writePasteBytes(id, kind, Buffer.from(body));
  const p: Paste = {
    id, kind, filename: id + '.png', contentType: 'image/png', size: w.size, blobRef: w.ref, storage: w.storage,
    language: '', visibility: 'unlisted', ownerId: '', ownerName: '', createdAt: new Date(), updatedAt: null, expiresAt: null,
    passwordHash: '', passwordGenerated: false,
  };
  store.createPaste(p);
}

async function editImage(store: Store, id: string, body: string): Promise<void> {
  const p = store.getPaste(id);
  const w = await store.writePasteBytes(id, p.kind, Buffer.from(body));
  await store.updatePaste({ ...p, size: w.size, blobRef: w.ref, storage: w.storage, updatedAt: null });
}

const cli = async (args: string[], objects: MemoryObjectStore) => {
  const o: string[] = [];
  const e: string[] = [];
  const code = await runVerifyRestore(args, { stdout: { write: (s: string) => void o.push(s) }, stderr: { write: (s: string) => void e.push(s) }, env: {}, objects });
  return { code, out: o.join(''), err: e.join('') };
};

/**
 * The live service: 24 image pastes, each with an attachment. Writers edit,
 * replace attachments and delete while the database is backed up online, and
 * for a while after. Returns the copy, the bucket and the canaries.
 */
async function backupDuringWrites() {
  const live = tmp('paste-live-');
  const copy = tmp('paste-copy-');
  const mem = new MemoryObjectStore();
  const store = Store.open(live, { objects: mem });
  const ids = Array.from({ length: 24 }, (_, i) => `img${String(i).padStart(5, '0')}`);
  for (const id of ids) {
    await createImage(store, id, `image ${id} v0`, Number(id.slice(3)) % 2 ? 'text' : 'image');
    await store.addAttachmentStream(id, 'a.png', 'image/png', [Buffer.from(`attachment ${id} v0`)]);
  }
  // Acknowledged before the backup starts: must be in the copy and read back.
  await createImage(store, 'canary01', 'canary written before the backup', 'text');

  let snapshotTaken = false;
  let roundsAfter = 0;
  const deleted = new Set<string>();
  const writer = async (w: number) => {
    for (let round = 0; (!snapshotTaken || roundsAfter < 40) && round < 5000; round++) {
      if (snapshotTaken) roundsAfter++;
      // Real uploads yield to the event loop; the memory store does not, so
      // yield here, or the backup below would never get a turn.
      await new Promise((r) => setImmediate(r));
      const id = ids[(w * 7 + round * 5) % ids.length];
      if (deleted.has(id)) continue;
      if (round % 9 === 8 && w === 0) {
        deleted.add(id);
        await store.deletePaste(id);
      } else if (round % 2 === 0) {
        await editImage(store, id, `image ${id} w${w} r${round}`);
      } else {
        await store.addAttachmentStream(id, 'a.png', 'image/png', [Buffer.from(`attachment ${id} w${w} r${round}`)]);
      }
    }
  };
  const backup = (async () => {
    // Let the writers get going, then copy the database online.
    await new Promise((r) => setTimeout(r, 5));
    const db = new Database(path.join(live, DB_FILENAME), { readonly: true });
    try {
      await db.backup(path.join(copy, DB_FILENAME));
    } finally {
      db.close();
    }
    snapshotTaken = true;
    // Acknowledged after the backup: must NOT be in the copy.
    await createImage(store, 'canary02', 'canary written after the backup');
  })();
  await Promise.all([writer(0), writer(1), writer(2), backup]);
  store.close();
  return { copy, mem };
}

async function copyAtPositionP() {
  const live = tmp('paste-position-live-');
  const copy = tmp('paste-position-P-');
  const mem = new MemoryObjectStore();
  const store = Store.open(live, { objects: mem });
  const originals = new Map([
    ['deleted1', 'delete at P: café 🪣\n'],
    ['expired1', 'expiry at P: identical bytes\n'],
    ['edited01', 'edit at P: original text\n'],
  ]);
  for (const [id, body] of originals) await createImage(store, id, body, 'text');
  const exp = store.getPaste('expired1');
  exp.expiresAt = new Date(Date.now() + 3600_000);
  await store.updatePaste(exp);
  const keys = new Map([...originals.keys()].map((id) => [id, pasteObjectKey(id, store.getPaste(id).blobRef)]));
  const db = new Database(path.join(live, DB_FILENAME), { readonly: true });
  try { await db.backup(path.join(copy, DB_FILENAME)); } finally { db.close(); }
  // Every destructive action occurs strictly after position P.
  await store.deletePaste('deleted1');
  const now = vi.spyOn(Date, 'now').mockReturnValue(exp.expiresAt.getTime() + 1000);
  try { expect(await store.purgeExpired()).toBe(1); } finally { now.mockRestore(); }
  await editImage(store, 'edited01', 'replacement after P');
  store.close();
  for (const key of keys.values()) expect(mem.objects.has(key)).toBe(false);
  return { copy, mem, originals, keys };
}

describe('restore from DB position P before delete, expiry and edit', () => {
  it('restores all three text bodies byte for byte and by sha256', async () => {
    const { copy, mem, originals } = await copyAtPositionP();
    expect((await cli([copy], mem)).code).toBe(1);
    const restored = await cli(['-restore-objects', '-apply', copy], mem);
    expect(restored.code, restored.out + restored.err).toBe(0);
    expect(restored.out).toContain('objects restored     3 of 3 missing (0 unrecoverable)');
    expect((await cli([copy], mem)).code).toBe(0);
    const store = Store.open(copy, { objects: mem });
    try {
      for (const [id, body] of originals) {
        const bytes = await readAllStream(await store.openPasteContent(store.getPaste(id)));
        expect(bytes, id).toEqual(Buffer.from(body));
        const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
        expect(sha256(bytes), id).toBe(sha256(body));
      }
    } finally { store.close(); }
  });

  it.each(['deleted1', 'expired1', 'edited01'])('lifecycle loss for %s is named and fails both restore and verify', async (victim) => {
    const { copy, mem, keys } = await copyAtPositionP();
    const key = keys.get(victim)!;
    mem.history.set(key, mem.history.get(key)!.filter((v) => v.data === null));
    const restore = await cli(['-restore-objects', '-apply', copy], mem);
    expect(restore.code).toBe(1);
    expect(restore.out).toContain('1 unrecoverable');
    expect(restore.out).toContain(victim);
    expect(restore.out).toContain(`s3:${key}`);
    expect(restore.out).toContain('not restorable');
    const verify = await cli([copy], mem);
    expect(verify.code).toBe(1);
    expect(verify.out).toContain(`pastes ${victim}: blob absent at s3:${key}`);
  });
});

describe('restore of an online backup with the object store (paste#6)', () => {
  it('rows in the copy name objects deleted since; -restore-objects finds every one, -apply brings them back', async () => {
    const { copy, mem } = await backupDuringWrites();

    // The hazard is real: without restoring, the copy has rows whose objects are gone.
    const plain = await cli([copy], mem);
    expect(plain.code).toBe(1);
    const missing = Number(/missing \((\d+)\)/.exec(plain.out)?.[1] ?? 0);
    expect(missing).toBeGreaterThan(0);

    // Dry run: every one restorable, and the bucket is not written to.
    const before = mem.calls.length;
    const dry = await cli(['-restore-objects', copy], mem);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain(`objects restorable   ${missing} of ${missing} missing (0 unrecoverable); dry run, nothing changed`);
    expect(dry.out).toContain('add -apply to restore them');
    expect(mem.calls.slice(before).filter((c) => !/^(head|get|versions) /.test(c))).toEqual([]);

    // Apply, then everything verifies, digests included.
    const applied = await cli(['-restore-objects', '-apply', copy], mem);
    expect(applied.code).toBe(0);
    expect(applied.out).toContain(`objects restored     ${missing} of ${missing} missing (0 unrecoverable)`);
    expect(applied.out).toContain('MISMATCHED ROWS      0');
    expect(applied.out).toContain('every committed row resolves to its bytes');
    expect((await cli([copy], mem)).code).toBe(0);

    // Read back through the store on the restored copy: the pre-backup canary
    // with its exact bytes, the post-backup one absent.
    const restored = Store.open(copy, { objects: mem });
    try {
      const rows = new Database(path.join(copy, DB_FILENAME), { readonly: true });
      try {
        for (const { id } of rows.prepare('SELECT id FROM pastes').all() as { id: string }[]) {
          const p = restored.getPaste(id);
          const key = `pastes/${id}/${p.blobRef}`;
          const original = mem.history.get(key)!.find((v) => v.data !== null)!.data;
          expect(await readAllStream(await restored.openPasteContent(p))).toEqual(original);
        }
      } finally { rows.close(); }
      const c1 = restored.getPaste('canary01');
      expect((await readAllStream(await restored.openPasteContent(c1))).toString()).toBe('canary written before the backup');
      expect(() => restored.getPaste('canary02')).toThrow(NotFoundError);
    } finally {
      restored.close();
    }
  });

  it('an object whose versions have expired is reported as not restorable (exit 1)', async () => {
    const { copy, mem } = await backupDuringWrites();
    // One object the copy names and the live bucket has deleted since.
    const victim = /s3:(\S+)/.exec((await cli([copy], mem)).out)?.[1];
    expect(victim).toBeDefined();
    // The bucket's lifecycle expired its noncurrent versions; only the delete marker is left.
    mem.history.set(victim!, mem.history.get(victim!)!.filter((v) => v.data === null));
    const r = await cli(['-restore-objects', copy], mem);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/\(1 unrecoverable\)/);
    expect(r.out).toContain(`s3:${victim}`);
    expect(r.out).toContain('not restorable: no version at');
  });

  it('flags: -apply needs -restore-objects; -restore-objects without -apply refuses -api; and needs the object store', async () => {
    const mem = new MemoryObjectStore();
    expect((await cli(['-apply', '/nonexistent'], mem)).code).toBe(2);
    expect((await cli(['-restore-objects', '-api', 'http://127.0.0.1:1', '/nonexistent'], mem)).err).toContain('add -apply');
    expect((await cli(['-restore-objects', '-skip-object-store', '/nonexistent'], mem)).code).toBe(2);
  });
});
