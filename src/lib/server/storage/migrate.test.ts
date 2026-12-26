// paste-admin migrate-objects (paste#21): dry run, apply, idempotence, and
// that nothing is flipped or deleted without a verified copy in the bucket.
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runAdmin, type IO } from '../admin-cli';
import { migrateObjects, type MigrateReport } from './migrate';
import { MemoryObjectStore, attachmentObjectKey, pasteObjectKey, readAllStream } from './objects';
import { Store } from './store';
import { tempDir } from './testutil';
import type { Paste } from './types';

/** A data directory written before the object store existed. */
function legacyTree(): { dir: string; img: Paste; txt: Paste } {
  const dir = tempDir();
  const s = Store.open(dir);
  try {
    const mk = (id: string, kind: Paste['kind'], body: string): Paste => {
      const w = s.putBlob(id, body);
      const p: Paste = {
        id, kind, filename: id, contentType: 'application/octet-stream', size: w.size, language: '', visibility: 'unlisted',
        ownerId: 'u1', ownerName: 'alice', createdAt: new Date(), updatedAt: null, expiresAt: null, blobRef: w.ref,
        passwordHash: '', passwordGenerated: false,
      };
      s.createPaste(p);
      return p;
    };
    const img = mk('img00001', 'image', 'IMAGE-BYTES');
    const txt = mk('txt00001', 'text', 'text body');
    s.addAttachment(txt.id, 'a.png', 'image/png', 'PNG-A');
    s.addAttachment(img.id, 'b.bin', 'application/octet-stream', 'BIN-BB');
    return { dir, img: s.getPaste(img.id), txt: s.getPaste(txt.id) };
  } finally {
    s.close();
  }
}

async function migrate(dir: string, mem: MemoryObjectStore | null, apply: boolean, removeLocal = false, includeText = false) {
  const s = Store.open(dir, { objects: mem });
  const lines: string[] = [];
  try {
    const rep = await migrateObjects(s, mem, { apply, removeLocal, includeText, out: (l) => lines.push(l) });
    return { rep, lines, rows: { img: s.getPaste('img00001'), txt: s.getPaste('txt00001'), a: s.getAttachment('txt00001', 'a.png'), b: s.getAttachment('img00001', 'b.bin') } };
  } finally {
    s.close();
  }
}

const counts = (r: MigrateReport) => [r.candidates, r.migrated, r.failures.length];

describe('migrate-objects (paste#21)', () => {
  it('dry run counts rows and bytes and touches nothing', async () => {
    const { dir } = legacyTree();
    const mem = new MemoryObjectStore();
    const { rep, rows } = await migrate(dir, mem, false);
    expect(counts(rep)).toEqual([3, 0, 0]);
    expect(rep.candidateBytes).toBe('IMAGE-BYTES'.length + 'PNG-A'.length + 'BIN-BB'.length);
    expect(mem.calls).toEqual([]);
    expect([rows.img.storage, rows.a.storage, rows.b.storage]).toEqual(['fs', 'fs', 'fs']);
  });

  it('apply uploads, verifies, flips; text stays; local copies stay until --remove-local', async () => {
    const { dir, img } = legacyTree();
    const mem = new MemoryObjectStore();
    const { rep, rows } = await migrate(dir, mem, true);
    expect(counts(rep)).toEqual([3, 3, 0]);
    expect([rows.img.storage, rows.txt.storage, rows.a.storage, rows.b.storage]).toEqual(['s3', 'fs', 's3', 's3']);
    // Every put was followed by a read-back before the flip.
    expect(mem.calls).toEqual([
      `put ${pasteObjectKey(img.id, img.blobRef)}`, `get ${pasteObjectKey(img.id, img.blobRef)}`,
      `put ${attachmentObjectKey('img00001', 'b.bin', rows.b.blobRef)}`, `get ${attachmentObjectKey('img00001', 'b.bin', rows.b.blobRef)}`,
      `put ${attachmentObjectKey('txt00001', 'a.png', rows.a.blobRef)}`, `get ${attachmentObjectKey('txt00001', 'a.png', rows.a.blobRef)}`,
    ]);
    const s = Store.open(dir, { objects: mem });
    try {
      expect((await readAllStream(await s.openPasteContent(s.getPaste(img.id)))).toString()).toBe('IMAGE-BYTES');
      expect(fs.existsSync(s.blobPathFor(img.id, img.blobRef)), 'apply alone removed a local copy').toBe(true);
    } finally {
      s.close();
    }
  });

  it('includes text only when opted in, with verified local removal and CLI wiring', async () => {
    const { dir, txt } = legacyTree();
    const mem = new MemoryObjectStore();
    expect((await migrate(dir, mem, false, false, true)).rep.candidates).toBe(4);
    expect(mem.calls).toEqual([]);
    const out: string[] = [];
    const code = await runAdmin(['migrate-objects', '-data-dir', dir, '-include-text', '-apply', '-remove-local'], {
      objects: mem, env: {}, stdout: { write: (s) => void out.push(s) }, stderr: { write: (s) => void out.push(s) },
    });
    expect(code, out.join('')).toBe(0);
    const s = Store.open(dir, { objects: mem });
    try {
      expect(s.getPaste(txt.id).storage).toBe('s3');
      expect(await s.readPasteHead(s.getPaste(txt.id), 100)).toEqual(Buffer.from('text body'));
      expect(fs.readFileSync(s.blobPathFor(txt.id, txt.blobRef), 'utf8')).toBe('text body');
    } finally { s.close(); }
    const later = await migrate(dir, mem, true, true, true);
    expect(later.rep.candidates).toBe(0);
    expect(later.rep.localRemoved).toBe(1);
    const reopened = Store.open(dir, { objects: mem });
    try { expect(fs.existsSync(reopened.blobPathFor(txt.id, txt.blobRef))).toBe(false); } finally { reopened.close(); }
  });

  it('is idempotent: a second run finds nothing to move', async () => {
    const { dir } = legacyTree();
    const mem = new MemoryObjectStore();
    await migrate(dir, mem, true);
    mem.calls.length = 0;
    const { rep } = await migrate(dir, mem, true);
    expect(counts(rep)).toEqual([0, 0, 0]);
    expect(mem.calls).toEqual([]);
  });

  it('a corrupted object fails verification and the row stays on fs', async () => {
    const { dir, img } = legacyTree();
    const mem = new MemoryObjectStore();
    const put = mem.put.bind(mem);
    mem.put = async (key, src, size, md5) => {
      await put(key, src, size, md5);
      // The store acknowledged, then serves different bytes of the same length.
      if (key.startsWith('pastes/')) mem.objects.set(key, Buffer.from('IMAGE-BYTEZ'));
    };
    const { rep, rows, lines } = await migrate(dir, mem, true);
    expect(counts(rep)).toEqual([3, 2, 1]);
    expect(rows.img.storage, 'a row was flipped onto unverified bytes').toBe('fs');
    expect(lines.join('\n')).toMatch(/FAILED {4}pastes img00001: object hashes to .* \(left as it was\)/);
    // Still served from the data directory.
    const s = Store.open(dir, { objects: mem });
    try {
      expect((await readAllStream(await s.openPasteContent(s.getPaste(img.id)))).toString()).toBe('IMAGE-BYTES');
    } finally {
      s.close();
    }
  });

  it('a local file that disagrees with its row is not uploaded', async () => {
    const { dir } = legacyTree();
    const s = Store.open(dir);
    const a = s.getAttachment('txt00001', 'a.png');
    fs.writeFileSync(s.attachmentPathFor('txt00001', 'a.png', a.blobRef), 'PNG-X');
    s.close();
    const mem = new MemoryObjectStore();
    const { rep, rows } = await migrate(dir, mem, true);
    expect(rep.failures).toEqual([expect.stringMatching(/^attachments txt00001\/a.png: local file hashes to /)]);
    expect(rows.a.storage).toBe('fs');
    expect(mem.calls.some((c) => c.includes('a.png'))).toBe(false);
  });

  it('a row that changes mid-migration is left on fs', async () => {
    const { dir, img } = legacyTree();
    const mem = new MemoryObjectStore();
    mem.failGet = (key) => {
      if (key.startsWith('pastes/')) {
        // Another process (the server) edits the paste between the upload
        // and the flip, while the object is being read back.
        const other = Store.open(dir);
        try {
          const w = other.putBlob(img.id, 'EDITED');
          void other.updatePaste({ ...other.getPaste(img.id), size: w.size, blobRef: w.ref, storage: w.storage });
        } finally {
          other.close();
        }
      }
      return null;
    };
    const { rep, rows } = await migrate(dir, mem, true);
    expect(rep.changed).toBe(1);
    expect(rows.img.storage).toBe('fs');
    expect(rows.img.blobRef).not.toBe(img.blobRef);
  });

  it('--remove-local deletes a local copy only after re-verifying the object', async () => {
    const { dir, img } = legacyTree();
    const mem = new MemoryObjectStore();
    await migrate(dir, mem, true);
    const imgKey = pasteObjectKey(img.id, img.blobRef);
    const s0 = Store.open(dir);
    const imgPath = s0.blobPathFor(img.id, img.blobRef);
    const aPath = s0.attachmentPathFor('txt00001', 'a.png', s0.getAttachment('txt00001', 'a.png').blobRef);
    const bPath = s0.attachmentPathFor('img00001', 'b.bin', s0.getAttachment('img00001', 'b.bin').blobRef);
    s0.close();

    // Dry run: counts, deletes nothing, reads nothing.
    mem.calls.length = 0;
    const dry = await migrate(dir, mem, false, true);
    expect([dry.rep.localCopies, dry.rep.localRemoved]).toEqual([3, 0]);
    expect(mem.calls).toEqual([]);
    expect([imgPath, aPath, bPath].every((p) => fs.existsSync(p))).toBe(true);

    // The bucket lost one object's integrity: that local copy must survive.
    mem.objects.set(imgKey, Buffer.from('IMAGE-BYTEZ'));
    const run = await migrate(dir, mem, true, true);
    expect(run.rep.localRemoved).toBe(2);
    expect(run.rep.failures).toEqual([expect.stringMatching(/^pastes img00001: local copy kept: object hashes to /)]);
    expect(fs.existsSync(imgPath), 'deleted the only good copy').toBe(true);
    expect(fs.existsSync(aPath) || fs.existsSync(bPath)).toBe(false);
    expect(run.rows.img.storage).toBe('s3');
  });

  it('through paste-admin: dry run by default, exit 1 on a failed row, exit 2 without settings', async () => {
    const { dir } = legacyTree();
    const mem = new MemoryObjectStore();
    const cli = async (argv: string[], objects?: MemoryObjectStore | null, env: Record<string, string> = {}) => {
      let stdout = '';
      let stderr = '';
      const io: IO = { stdout: { write: (s) => void (stdout += s) }, stderr: { write: (s) => void (stderr += s) }, env, objects };
      return { code: await runAdmin(['migrate-objects', '--data-dir', dir, ...argv], io), stdout, stderr };
    };
    const dry = await cli([], mem);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain('would migrate 3 row(s), 22 bytes');
    expect(dry.stdout).toContain('dry run: nothing changed');

    const noEnv = await cli(['--apply'], undefined, { S3_BUCKET: 'paste', S3_SECRET_ACCESS_KEY: 'very-secret-value' });
    expect(noEnv.code).toBe(2);
    expect(noEnv.stderr).toBe('migrate-objects: OBJECT_STORE=s3 requires S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY_ID\n');

    mem.failPut = (key) => (key.includes('b.bin') ? new Error('AccessDenied') : null);
    const partial = await cli(['--apply'], mem);
    expect(partial.code).toBe(1);
    expect(partial.stdout).toContain('migrated 2 of 3 row(s)');
    expect(partial.stderr).toContain('1 row(s) failed verification');
    mem.failPut = null;
    const rest = await cli(['--apply'], mem);
    expect(rest.code).toBe(0);
    expect(rest.stdout).toContain('migrated 1 of 1 row(s)');
  });
});
