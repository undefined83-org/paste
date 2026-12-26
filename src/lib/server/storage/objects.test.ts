// paste#21: the store with an object store configured. Upload bytes
// (attachments and all paste bodies) go to the bucket, and the backup contract's ordering holds for objects too:
// acknowledged bytes before the row, row before the bytes on delete.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryObjectStore, attachmentObjectKey, pasteObjectKey, readAllStream } from './objects';
import { Store } from './store';
import { newObjectStore, newStore, tempDir } from './testutil';
import type { Paste } from './types';
import { checkObjects, run } from '../verify';
import { runVerifyRestore } from '../verify-cli';

async function createUpload(s: Store, id: string, kind: Paste['kind'], body: string | Buffer, extra: Partial<Paste> = {}): Promise<Paste> {
  const w = await s.writePasteBytes(id, kind, typeof body === 'string' ? Buffer.from(body) : body);
  const p: Paste = {
    id, kind, filename: id + '.bin', contentType: 'application/octet-stream', size: w.size, language: '',
    visibility: 'public', ownerId: 'u1', ownerName: 'alice', createdAt: new Date(), updatedAt: null, expiresAt: null,
    blobRef: w.ref, storage: w.storage, passwordHash: '', passwordGenerated: false, ...extra,
  };
  s.createPaste(p);
  return p;
}

const stream = (b: string | Buffer) => [typeof b === 'string' ? Buffer.from(b) : b];

/** Every file under dir (relative), for "nothing landed on the PVC" checks. */
function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(path.relative(dir, p));
    }
  };
  walk(dir);
  return out.filter((f) => !f.startsWith('paste.sqlite'));
}

describe('object store (paste#21)', () => {
  it('all paste bytes, including text, go to the bucket', async () => {
    const { s, mem, dir } = newObjectStore();
    const img = await createUpload(s, 'img00001', 'image', 'PNGDATA');
    expect(img.storage).toBe('s3');
    expect(s.getPaste('img00001').storage).toBe('s3');
    expect(mem.objects.get(pasteObjectKey('img00001', img.blobRef))?.toString()).toBe('PNGDATA');

    const txt = await createUpload(s, 'txt00001', 'text', 'hello');
    expect(txt.storage).toBe('s3');
    expect((await s.readPasteHead(s.getPaste(txt.id), 5)).toString()).toBe('hello');
    expect([...mem.objects.keys()]).toEqual([pasteObjectKey('img00001', img.blobRef), pasteObjectKey(txt.id, txt.blobRef)]);
    // Staged uploads do not linger, and nothing of the image is on the PVC.
    expect(files(dir)).toEqual([]);
  });

  it.each(['create', 'edit'] as const)('a crash after a text put before %s leaves only a reported orphan', async (operation) => {
    const { s, mem, dir } = newObjectStore();
    const old = operation === 'edit' ? await createUpload(s, 'crash001', 'text', 'old body') : null;
    // Successful MD5-checked put, then simulate process loss before createPaste/updatePaste.
    const staged = await s.writePasteBytes('crash001', 'text', 'uncommitted text');
    const key = pasteObjectKey('crash001', staged.ref);
    s.close();
    const reopened = Store.open(dir, { objects: mem });
    try {
      if (old) expect(await reopened.readPasteHead(reopened.getPaste(old.id), 100)).toEqual(Buffer.from('old body'));
      else expect(reopened.pasteIdExists('crash001')).toBe(false);
      const report = run(dir);
      await checkObjects(report, mem);
      expect(report.ok()).toBe(true);
      expect(mem.objects.has(key)).toBe(true);
      const out: string[] = [];
      const code = await runVerifyRestore(['-list-object-orphans', dir], {
        objects: mem, stdout: { write: (s) => void out.push(s) }, stderr: { write: (s) => void out.push(s) },
      });
      expect(code).toBe(0);
      expect(out.join('')).toContain('unreferenced objects 1 (not damage; nothing deleted)');
      expect(out.join('')).toContain(`unreferenced  s3:${key}`);
      expect(mem.calls.some((c) => c.startsWith('delete '))).toBe(false);
    } finally { reopened.close(); }
  });

  it('bounded reads request only the head and release streams, including on errors', async () => {
    const { s, mem } = newObjectStore();
    const p = await createUpload(s, 'head0001', 'text', '0123456789');
    const get = mem.get.bind(mem);
    const ranges: unknown[] = [];
    mem.get = async (key, range) => { ranges.push(range); return get(key, range); };
    expect(await s.readPasteHead(p, 4)).toEqual(Buffer.from('0123'));
    expect(ranges).toEqual([{ start: 0, end: 3 }]);
    const empty = await createUpload(s, 'empty001', 'text', '');
    expect(await s.readPasteHead(empty, 4)).toEqual(Buffer.alloc(0));
    expect(ranges).toHaveLength(1);
    mem.get = async () => new ReadableStream({ start(c) { c.error(new Error('read interrupted')); } });
    await expect(s.readPasteHead(p, 4)).rejects.toThrow('read interrupted');
  });

  it('without an object store everything stays on the data directory', async () => {
    const s = newStore();
    const img = await createUpload(s, 'img00002', 'image', 'PNGDATA');
    expect(img.storage).toBe('fs');
    expect(fs.existsSync(s.blobPathFor('img00002', img.blobRef))).toBe(true);
  });

  it('reads the committed bytes back, whole and by range', async () => {
    const { s } = newObjectStore();
    const p = await createUpload(s, 'vid00001', 'video', '0123456789');
    const row = s.getPaste(p.id);
    expect((await readAllStream(await s.openPasteContent(row))).toString()).toBe('0123456789');
    expect((await readAllStream(await s.openPasteContent(row, { start: 2, end: 5 }))).toString()).toBe('2345');
    // The sync, file-only reader refuses rather than reading a wrong path.
    expect(() => s.openBlob(p.id)).toThrow(/object store/);
  });

  it('a failed PutObject leaves no row and no staged file', async () => {
    const { s, mem, dir } = newObjectStore();
    mem.failPut = () => new Error('503 SlowDown');
    await expect(s.writePasteBytes('fail0001', 'image', Buffer.from('x'))).rejects.toThrow('SlowDown');
    expect(s.pasteIdExists('fail0001')).toBe(false);
    mem.failPut = null;
    await createUpload(s, 'host0001', 'text', 'host');
    mem.failPut = () => new Error('503 SlowDown');
    await expect(s.addAttachmentStream('host0001', 'a.png', 'image/png', stream('PNG'))).rejects.toThrow('SlowDown');
    expect(s.listAttachments('host0001')).toEqual([]);
    expect(fs.readdirSync(path.join(dir, 'staging'))).toEqual([]);
  });

  it('an attachment row commits only after the store acknowledged the bytes', async () => {
    const { s, mem } = newObjectStore();
    await createUpload(s, 'host0002', 'text', 'host');
    let rowAtPut: unknown = 'unset';
    mem.failPut = () => {
      rowAtPut = s.listAttachments('host0002').length;
      return null;
    };
    const a = await s.addAttachmentStream('host0002', 'shot.png', 'image/png', stream('PNG'));
    expect(rowAtPut, 'the row existed before PutObject returned').toBe(0);
    expect(a.storage).toBe('s3');
    expect(s.getAttachment('host0002', 'shot.png').storage).toBe('s3');
    const { open } = s.openAttachmentContent('host0002', 'shot.png');
    expect((await readAllStream(await open({ start: 1, end: 2 }))).toString()).toBe('NG');
  });

  it.each(['file', 'text'] as const)('delete %s removes the row first, then the paste and attachment objects', async (kind) => {
    const { s, mem } = newObjectStore();
    const p = await createUpload(s, 'del00001', kind, 'FILE');
    await s.addAttachmentStream(p.id, 'a.txt', 'text/plain', stream('A'));
    const rowsAtDelete: boolean[] = [];
    mem.failDelete = () => {
      rowsAtDelete.push(s.pasteIdExists(p.id));
      return null;
    };
    await s.deletePaste(p.id);
    expect(rowsAtDelete, 'an object was deleted while its row still existed').toEqual([false, false]);
    expect([...mem.objects.keys()]).toEqual([]);
  });

  it('a failed object delete is logged and leaves an orphan, never a row', async () => {
    const { s, mem, logs } = newObjectStore();
    const p = await createUpload(s, 'del00002', 'image', 'IMG');
    mem.failDelete = () => new Error('connection reset');
    await s.deletePaste(p.id);
    expect(s.pasteIdExists(p.id)).toBe(false);
    expect(mem.objects.size).toBe(1);
    expect(logs).toEqual([expect.objectContaining({ level: 'warn', msg: 'object_delete_failed_orphaned',
      key: expect.stringMatching(/^pastes\/del00002\//), err: { category: 'error', type: 'Error' } })]);
    expect(JSON.stringify(logs)).not.toContain('connection reset');
  });

  it('removeAttachment and an overwrite delete the superseded object after the row moved', async () => {
    const { s, mem } = newObjectStore();
    await createUpload(s, 'host0003', 'text', 'host');
    const v1 = await s.addAttachmentStream('host0003', 'a.bin', 'application/octet-stream', stream('one'));
    const v2 = await s.addAttachmentStream('host0003', 'a.bin', 'application/octet-stream', stream('two'));
    expect([...mem.objects.keys()].filter((k) => k.startsWith('attachments/'))).toEqual([attachmentObjectKey('host0003', 'a.bin', v2.blobRef)]);
    expect(v1.blobRef).not.toBe(v2.blobRef);
    await s.removeAttachment('host0003', 'a.bin');
    expect([...mem.objects.keys()].filter((k) => k.startsWith('attachments/'))).toEqual([]);
  });

  it.each(['file', 'text'] as const)('an edit of %s repoints the row, then deletes the previous object', async (kind) => {
    const { s, mem } = newObjectStore();
    const p = await createUpload(s, 'edit0001', kind, 'first');
    const w = await s.writePasteBytes(p.id, p.kind, Buffer.from('second'));
    expect(w.ref).not.toBe(p.blobRef);
    mem.failDelete = () => {
      expect(s.getPaste(p.id).blobRef).toBe(w.ref);
      return null;
    };
    await s.updatePaste({ ...p, size: w.size, blobRef: w.ref, storage: w.storage });
    expect([...mem.objects.keys()]).toEqual([pasteObjectKey(p.id, w.ref)]);
  });

  it.each(['image', 'text'] as const)('purging expired %s pastes deletes their objects and attachment files', async (kind) => {
    const { s, mem } = newObjectStore();
    const past = new Date(Date.now() - 3600_000);
    const p = await createUpload(s, 'exp00001', kind, 'IMG', { expiresAt: past });
    await s.addAttachmentStream(p.id, 'a.txt', 'text/plain', stream('A'));
    const keep = await createUpload(s, 'keep0001', 'image', 'KEEP');
    expect(await s.purgeExpired()).toBe(1);
    expect(s.pasteIdExists(p.id)).toBe(false);
    expect([...mem.objects.keys()]).toEqual([pasteObjectKey(keep.id, keep.blobRef)]);
  });

  it('purge on the data directory also removes the attachment directory', async () => {
    const s = newStore();
    const w = s.putBlob('exp00002', 'x');
    s.createPaste({ id: 'exp00002', kind: 'text', size: 1, blobRef: w.ref, expiresAt: new Date(Date.now() - 1000) });
    s.addAttachment('exp00002', 'a.txt', 'text/plain', 'A');
    const dir = path.dirname(s.attachmentPathFor('exp00002', 'a.txt', s.getAttachment('exp00002', 'a.txt').blobRef));
    expect(await s.purgeExpired()).toBe(1);
    expect(fs.existsSync(dir), 'attachment files outlived their purged paste').toBe(false);
  });

  it('a delete still in flight lands before a re-upload of the same key, not after it', async () => {
    // A slug re-used at once with the same bytes maps to the same key. The
    // predecessor's cleanup must not delete the new row's object.
    const { s, mem } = newObjectStore();
    const p = await createUpload(s, 'reuse-me', 'image', 'SAME');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const del = mem.delete.bind(mem);
    mem.delete = async (key) => {
      await gate;
      return del(key);
    };
    const deleting = s.deletePaste(p.id);
    const again = createUpload(s, 'reuse-me', 'image', 'SAME');
    await new Promise((r) => setTimeout(r, 10));
    release();
    await deleting;
    const p2 = await again;
    expect(p2.blobRef).toBe(p.blobRef);
    expect(mem.objects.has(pasteObjectKey(p2.id, p2.blobRef)), 'the re-created paste lost its bytes').toBe(true);
  });

  it('a delete never removes a key a write in flight holds', async () => {
    const { s, mem } = newObjectStore();
    const p = await createUpload(s, 'pinned01', 'image', 'SAME');
    // Same id, same bytes: the new write's key equals the old row's key.
    const w = await s.writePasteBytes(p.id, 'image', Buffer.from('SAME'));
    await s.deletePaste(p.id);
    expect(mem.objects.has(pasteObjectKey(p.id, w.ref)), 'the uncommitted write lost its bytes').toBe(true);
    s.createPaste({ ...p, blobRef: w.ref, storage: w.storage });
    expect((await readAllStream(await s.openPasteContent(s.getPaste(p.id)))).toString()).toBe('SAME');
  });

  it('a row on s3 without a configured object store is an error to read, not a wrong file', async () => {
    const dir = tempDir();
    const mem = new MemoryObjectStore();
    const a = Store.open(dir, { objects: mem });
    const p = await createUpload(a, 'roll0001', 'image', 'IMG');
    a.close();
    const b = Store.open(dir);
    try {
      await expect(b.openPasteContent(b.getPaste(p.id))).rejects.toThrow(/no S3 settings are configured/);
    } finally {
      b.close();
    }
  });

  it('sync addAttachment refuses when the object store is configured', () => {
    const { s } = newObjectStore();
    expect(() => s.addAttachment('x', 'a.txt', 'text/plain', 'A')).toThrow(/addAttachmentStream/);
  });
});
