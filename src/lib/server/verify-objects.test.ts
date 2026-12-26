// paste#21: verify-restore on a tree whose upload bytes are in the object
// store. Such rows are never "missing from the volume": they are checked in
// the bucket, or the run says it could not tell (exit 2), or -- only when
// asked -- reported as NOT CHECKED.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryObjectStore, Store, readAllStream, type Paste } from './storage';
import { KIND_DIGEST_MISMATCH, KIND_MISSING, KIND_SIZE_MISMATCH, checkObjects, run } from './verify';
import { runVerifyRestore } from './verify-cli';

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

/**
 * A tree written through the product with an object store: one text paste
 * and one image paste and one attachment, all in the bucket.
 */
async function tree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-verify-s3-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mem = new MemoryObjectStore();
  const store = Store.open(dir, { objects: mem });
  const mk = async (id: string, kind: Paste['kind'], body: string) => {
    const w = await store.writePasteBytes(id, kind, Buffer.from(body));
    store.createPaste({
      id, kind, filename: id, contentType: 'application/octet-stream', size: w.size, blobRef: w.ref, storage: w.storage,
      visibility: 'unlisted', ownerId: '', ownerName: '', createdAt: new Date(), updatedAt: null, expiresAt: null,
    });
  };
  await mk('txt00001', 'text', 'hello');
  await mk('img00001', 'image', 'IMAGE');
  await store.addAttachmentStream('txt00001', 'a.png', 'image/png', [Buffer.from('PNG-A')]);
  store.close();
  return { dir, mem, imgRef: () => keyOf(mem, 'pastes/img00001/'), attKey: () => keyOf(mem, 'attachments/txt00001/') };
}

const keyOf = (mem: MemoryObjectStore, prefix: string) => [...mem.objects.keys()].find((k) => k.startsWith(prefix))!;

const io = (objects?: MemoryObjectStore | null, env: Record<string, string> = {}) => {
  const o: string[] = [];
  const e: string[] = [];
  return { o, e, io: { stdout: { write: (s: string) => void o.push(s) }, stderr: { write: (s: string) => void e.push(s) }, env, objects } };
};

describe('verify with an object store (paste#21)', () => {
  it('sets s3 rows aside instead of calling them missing, then checks them in the bucket', async () => {
    const { dir, mem } = await tree();
    const report = run(dir);
    expect(report.ok()).toBe(true);
    expect([report.pastesChecked, report.attachmentsChecked, report.objectRows.length]).toEqual([2, 1, 3]);
    await checkObjects(report, mem);
    expect(report.objectsChecked).toBe(3);
    expect(report.findings).toEqual([]);
  });

  it('finds a missing object, a short object and a same-length digest mismatch', async () => {
    const { dir, mem, imgRef, attKey } = await tree();
    mem.objects.set(attKey(), Buffer.from('PNG-B'));
    let report = run(dir);
    await checkObjects(report, mem);
    expect(report.findings.map((f) => [f.kind, f.table, f.path])).toEqual([[KIND_DIGEST_MISMATCH, 'attachments', `s3:${attKey()}`]]);

    mem.objects.set(imgRef(), Buffer.from('IMG'));
    mem.objects.delete(attKey());
    report = run(dir);
    await checkObjects(report, mem);
    expect(report.findings.map((f) => [f.kind, f.id])).toEqual([[KIND_SIZE_MISMATCH, 'img00001'], [KIND_MISSING, 'txt00001/a.png']]);
  });

  it('CLI: s3 rows and no settings is "could not tell" (exit 2), not a pass', async () => {
    const { dir } = await tree();
    const c = io(undefined, {});
    expect(await runVerifyRestore([dir], c.io)).toBe(2);
    expect(c.e.join('')).toContain('3 row(s) have their bytes in the object store');
  });

  it('CLI: incomplete S3 settings are a usage error naming what is missing', async () => {
    const { dir } = await tree();
    const c = io(undefined, { OBJECT_STORE: 's3', S3_BUCKET: 'b', S3_SECRET_ACCESS_KEY: 'very-secret-value' });
    expect(await runVerifyRestore([dir], c.io)).toBe(2);
    expect(c.e.join('')).toContain('OBJECT_STORE=s3 requires S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY_ID');
    expect(c.e.join('')).not.toContain('very-secret-value');
  });

  it('CLI: -skip-object-store reports the rows as NOT CHECKED', async () => {
    const { dir } = await tree();
    const c = io(undefined, {});
    expect(await runVerifyRestore(['-skip-object-store', dir], c.io)).toBe(0);
    expect(c.o.join('')).toMatch(/object store rows +3 NOT CHECKED here \(-skip-object-store\)/);
  });

  it('CLI: with the bucket, checked and counted; damage there is exit 1', async () => {
    const { dir, mem, imgRef } = await tree();
    let c = io(mem);
    expect(await runVerifyRestore([dir], c.io)).toBe(0);
    expect(c.o.join('')).toMatch(/object store rows +3 \(3 checked in memory\)/);
    const key = imgRef();
    mem.objects.delete(key);
    c = io(mem);
    expect(await runVerifyRestore([dir], c.io)).toBe(1);
    expect(c.o.join('')).toContain(`pastes img00001: blob absent at s3:${key}`);
  });

  it('CLI -api: an s3 paste reads back against the bucket bytes', async () => {
    const { dir, mem } = await tree();
    const store = Store.open(dir, { objects: mem });
    cleanups.unshift(() => store.close());
    let tamper = false;
    // A fake server answering from the product store, like the real routes.
    const fetchFn = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const m = /^\/([^/]+)\/(raw|files\/(.+))$/.exec(url.pathname)!;
      const id = decodeURIComponent(m[1]);
      const body = m[2] === 'raw'
        ? await readAllStream(await store.openPasteContent(store.getPaste(id)))
        : await readAllStream(await store.openAttachmentContent(id, decodeURIComponent(m[3])).open());
      if (tamper && id === 'img00001') body[0] ^= 1;
      return new Response(new Uint8Array(body), { status: 200 });
    }) as typeof fetch;
    let c = io(mem);
    expect(await runVerifyRestore(['-api', 'http://restored', '-canary', 'img00001', dir], c.io, fetchFn)).toBe(0);
    expect(c.o.join('')).toMatch(/ok +canary +img00001 +5 B +sha256 /);
    tamper = true;
    c = io(mem);
    expect(await runVerifyRestore(['-api', 'http://restored', '-canary', 'img00001', dir], c.io, fetchFn)).toBe(1);
    expect(c.o.join('')).toMatch(/FAILED +canary +img00001 +sha256 /);
    // Skipping the bucket: size only, and the line says so.
    tamper = false;
    c = io(undefined, {});
    expect(await runVerifyRestore(['-skip-object-store', '-api', 'http://restored', '-canary', 'img00001', dir], c.io, fetchFn)).toBe(0);
    expect(c.o.join('')).toMatch(/ok +canary +img00001 +5 B +size only: object store NOT CHECKED/);
  });
});
