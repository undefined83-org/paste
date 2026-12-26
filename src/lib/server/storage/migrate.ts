// paste-admin migrate-objects (paste#21): moves the bytes of rows that
// belong in the object store off the data directory, one row at a time.
// Existing text bodies are included only with --include-text:
//
//
//   1. upload the local file (Content-MD5 checked by the store),
//   2. read it back from the store and require the row's size AND sha256
//      (attachments carry theirs; for paste bytes it is the local file's),
//   3. only then flip the row to 's3', in a transaction, and only if it
//      still commits that exact version.
//
// A row that fails any step stays on 'fs' and is reported; nothing is
// deleted. --remove-local deletes a local copy only for a row already on
// 's3', after verifying the object again, and only if the row still names
// it. Every step is per row, so a run can stop anywhere and be re-run: rows
// already on 's3' are skipped, and a re-upload of a row still on 'fs'
// overwrites its key with the same bytes.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ObjectStore } from './objects';
import type { MigrationRow, Store } from './store';

export interface MigrateOptions {
  /** Make changes. Without it, report what would happen and touch nothing. */
  apply: boolean;
  /** Opt in to migrating existing text bodies; default keeps them on fs. */
  includeText?: boolean;
  /** Also delete local copies of rows on 's3' (after re-verifying each). */
  removeLocal: boolean;
  /** One line per event, without the trailing newline. */
  out: (line: string) => void;
}

export interface MigrateReport {
  /** Rows on 'fs' that belong in the object store, and their bytes. */
  candidates: number;
  candidateBytes: number;
  migrated: number;
  migratedBytes: number;
  /** Rows that changed while being migrated: left on 'fs', object orphaned. */
  changed: number;
  /** Rows on 's3' that still have a local copy. */
  localCopies: number;
  localCopyBytes: number;
  localRemoved: number;
  localRemovedBytes: number;
  /** Rows that failed a check; every one of them was left as it was. */
  failures: string[];
}

const label = (r: MigrationRow) => (r.table === 'pastes' ? `pastes ${r.pasteId}` : `attachments ${r.pasteId}/${r.name}`);

function hashFile(p: string): Promise<{ sha256: string; md5: string; size: number }> {
  return new Promise((resolve, reject) => {
    const sha = createHash('sha256');
    const md5 = createHash('md5');
    let size = 0;
    fs.createReadStream(p)
      .on('data', (c) => {
        const b = c as Buffer;
        sha.update(b);
        md5.update(b);
        size += b.length;
      })
      .on('error', reject)
      .on('end', () => resolve({ sha256: sha.digest('hex'), md5: md5.digest('base64'), size }));
  });
}

/**
 * Reads the object back and returns why it does not match, or null when
 * it holds exactly `size` bytes hashing to `sha256`.
 */
export async function verifyObject(objects: ObjectStore, key: string, size: number, sha256: string): Promise<string | null> {
  let stream: ReadableStream<Uint8Array>;
  try {
    stream = await objects.get(key);
  } catch (e) {
    return `read back: ${(e as Error).message}`;
  }
  const h = createHash('sha256');
  let n = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      h.update(value);
      n += value.byteLength;
    }
  } catch (e) {
    return `read back: ${(e as Error).message}`;
  }
  if (n !== size) return `object is ${n} bytes, row commits ${size}`;
  const got = h.digest('hex');
  if (got !== sha256.toLowerCase()) return `object hashes to ${got.slice(0, 12)}, expected ${sha256.slice(0, 12)}`;
  return null;
}

/**
 * The local file of a row, checked against the row before anything is
 * uploaded or deleted: it must exist at the committed size and, for an
 * attachment, the committed digest. Returns its hashes or the problem.
 */
async function checkLocal(r: MigrationRow): Promise<{ sha256: string; md5: string } | string> {
  let st: fs.Stats;
  try {
    st = fs.statSync(r.localPath);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? `local file missing (${r.localPath})` : (e as Error).message;
  }
  if (st.size !== r.size) return `local file is ${st.size} bytes, row commits ${r.size}`;
  const h = await hashFile(r.localPath);
  if (r.sha256 !== '' && h.sha256 !== r.sha256.toLowerCase()) {
    return `local file hashes to ${h.sha256.slice(0, 12)}, row commits ${r.sha256.slice(0, 12)}`;
  }
  return h;
}

/** Removes a now-empty per-paste attachment directory; anything else stays. */
function pruneDir(p: string): void {
  try {
    fs.rmdirSync(path.dirname(p));
  } catch {
    // not empty, or already gone
  }
}

export async function migrateObjects(store: Store, objects: ObjectStore | null, o: MigrateOptions): Promise<MigrateReport> {
  if (o.apply && !objects) throw new Error('migrate-objects --apply needs the object store settings');
  const rep: MigrateReport = {
    candidates: 0, candidateBytes: 0, migrated: 0, migratedBytes: 0, changed: 0,
    localCopies: 0, localCopyBytes: 0, localRemoved: 0, localRemovedBytes: 0, failures: [],
  };
  const fail = (r: MigrationRow, why: string) => {
    rep.failures.push(`${label(r)}: ${why}`);
    o.out(`FAILED    ${label(r)}: ${why} (left as it was)`);
  };

  const newlyMigratedText = new Set<string>();
  for (const r of store.objectMigrationCandidates(o.includeText)) {
    rep.candidates++;
    rep.candidateBytes += r.size;
    if (!o.apply) continue;
    const local = await checkLocal(r);
    if (typeof local === 'string') {
      fail(r, local);
      continue;
    }
    try {
      await objects!.put(r.key, r.localPath, r.size, local.md5);
    } catch (e) {
      fail(r, `upload: ${(e as Error).message}`);
      continue;
    }
    const bad = await verifyObject(objects!, r.key, r.size, local.sha256);
    if (bad) {
      fail(r, bad);
      continue;
    }
    if (!store.markOnObjectStore(r)) {
      rep.changed++;
      o.out(`CHANGED   ${label(r)}: the row changed meanwhile; left on fs (its uploaded object is an orphan)`);
      continue;
    }
    if (r.kind === 'text') newlyMigratedText.add(r.key);
    rep.migrated++;
    rep.migratedBytes += r.size;
    o.out(`migrated  ${label(r)} (${r.size} B) -> ${r.key}`);
  }

  if (o.removeLocal) {
    for (const r of store.rowsOnObjectStore(o.includeText)) {
      // A text migration always keeps its source bytes. Local removal is
      // permitted only on a separate later invocation, after another verify.
      if (newlyMigratedText.has(r.key)) continue;
      if (!fs.existsSync(r.localPath)) continue;
      rep.localCopies++;
      rep.localCopyBytes += r.size;
      if (!o.apply) continue;
      // The local copy is the reference for a paste row's digest; for an
      // attachment the row's own digest is, and the copy must agree too.
      const local = await checkLocal(r);
      if (typeof local === 'string') {
        fail(r, `local copy kept: ${local}`);
        continue;
      }
      const bad = await verifyObject(objects!, r.key, r.size, r.sha256 !== '' ? r.sha256 : local.sha256);
      if (bad) {
        fail(r, `local copy kept: ${bad}`);
        continue;
      }
      // Re-read the row just before the unlink: only a row still on 's3'
      // at this version makes the local copy redundant.
      if (!store.isOnObjectStore(r)) {
        o.out(`CHANGED   ${label(r)}: the row changed meanwhile; local copy kept`);
        continue;
      }
      try {
        fs.unlinkSync(r.localPath);
      } catch (e) {
        fail(r, `remove local copy: ${(e as Error).message}`);
        continue;
      }
      if (r.table === 'attachments') pruneDir(r.localPath);
      rep.localRemoved++;
      rep.localRemovedBytes += r.size;
      o.out(`removed   ${label(r)} local copy (${r.size} B)`);
    }
  }
  return rep;
}
