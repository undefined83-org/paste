// Port of internal/verify. Answers one question about a Paste data directory:
// does every committed row resolve to the bytes it claims?
//
// It exists because that was not always guaranteed. Two mutation paths --
// paste editing and attachment overwrite -- replaced a blob in place and
// committed the row describing it afterwards. A snapshot taken between those
// two steps, or a process death there, leaves a row whose size (and for
// attachments, whose digest) describes bytes that are no longer on disk.
//
// So this is a detector before it is a rehearsal. Run against a copy of live
// data it reports damage that already happened; run against a restored backup
// it is the acceptance check for undefined83-org/paste#5.
//
// It never writes to the tree it is given. SQLite may recover a WAL into the
// copy -- that is required to read committed data honestly, and is why this
// must be pointed at a copy and never at the live volume.
//
// Deliberately self-contained (better-sqlite3 + node:*), with its own copy of
// the blob layout: the verifier has to be able to disagree with the product
// about where a blob lives, and sharing the product's path function would make
// that impossible to detect.
//
// Rows whose bytes are in the object store (storage = 's3', paste#21) are not
// on the volume at all. run() sets them aside in Report.objectRows rather than
// calling them missing; checkObjects() then checks each against the bucket
// (existence and size; and the digest for attachments). The object keys are
// mirrored here too, for the same reason as the paths. Only the transport
// (the ObjectStore interface) is shared with the product.
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ObjectStore } from './storage/objects';

/**
 * Classifies a finding. The distinction is the whole point: an unreferenced
 * blob is the orphan policy's harmless class and must never be counted as
 * damage, while a mismatch is a row that lies about its own bytes.
 */
export type Kind = 'missing' | 'size-mismatch' | 'digest-mismatch';
/** A committed row whose blob is not on disk at all. */
export const KIND_MISSING: Kind = 'missing';
/** A blob present at the wrong length. */
export const KIND_SIZE_MISMATCH: Kind = 'size-mismatch';
/**
 * An attachment blob whose content hashes to something other than the digest
 * committed with it. Only attachments carry a digest.
 */
export const KIND_DIGEST_MISMATCH: Kind = 'digest-mismatch';

/** One row that does not resolve to its bytes. */
export interface Finding {
  kind: Kind;
  /** "pastes" or "attachments". */
  table: string;
  /** The paste id, or "<paste id>/<name>" for an attachment. */
  id: string;
  /** Where the blob was looked for: a path, or "s3:<key>" for an object. */
  path: string;
  /** What the row committed. */
  expectedSize: number;
  /** What is on disk, or -1 when nothing is there. */
  actualSize: number;
  /** Set for digest-mismatch only. */
  expectedDigest: string;
  actualDigest: string;
  /**
   * The row's own timestamp where it has one, so a reader can see whether a
   * mismatch is plausibly the overwrite race (a recent edit) or something
   * older. null when the row carries no such column or it was never set.
   */
  updatedAt: Date | null;
}

function short(digest: string): string {
  return digest.length <= 12 ? digest : digest.slice(0, 12);
}

/** Go: Finding.String(). */
export function findingString(f: Finding): string {
  switch (f.kind) {
    case KIND_MISSING:
      return `${f.table} ${f.id}: blob absent at ${f.path} (row commits ${f.expectedSize} bytes)`;
    case KIND_SIZE_MISMATCH:
      return `${f.table} ${f.id}: blob is ${f.actualSize} bytes, row commits ${f.expectedSize} (${f.path})`;
    case KIND_DIGEST_MISMATCH:
      return `${f.table} ${f.id}: blob hashes to ${short(f.actualDigest)}, row commits ${short(f.expectedDigest)} (${f.path})`;
  }
  return `${f.table} ${f.id}: ${f.kind}`;
}

/** A row whose bytes are in the object store, set aside by run(). */
export interface ObjectRow {
  table: 'pastes' | 'attachments';
  /** As in Finding. */
  id: string;
  key: string;
  expectedSize: number;
  /** '' for a pastes row, which carries no digest. */
  expectedDigest: string;
  updatedAt: Date | null;
}

/** The outcome of one run. */
export class Report {
  /** SQLite's own verdict, "ok" when the database is sound. */
  integrityCheck = '';
  /**
   * The denominators. A zero finding count means nothing without them -- an
   * empty database also produces no findings.
   */
  pastesChecked = 0;
  attachmentsChecked = 0;
  /** The damage. Empty means every committed row resolved. */
  findings: Finding[] = [];
  /**
   * Files on disk that no row points at, relative to the data dir. Reported
   * separately and deliberately not treated as damage: every deletion path
   * removes the row before the blob, so these are the expected residue.
   */
  unreferencedBlobs: string[] = [];
  /** Bucket inventory minus committed keys, only populated by an explicit audit. */
  unreferencedObjects: string[] = [];
  /**
   * Rows (among those counted above) whose bytes are in the object store.
   * Not checked by run(); checkObjects() checks them and counts them in
   * objectsChecked. A local copy left by the migration is unreferenced.
   */
  objectRows: ObjectRow[] = [];
  objectsChecked = 0;

  /** Whether the tree satisfies the contract (for the rows checked). */
  ok(): boolean {
    return this.integrityCheck === 'ok' && this.findings.length === 0;
  }
}

function finding(p: Partial<Finding> & Pick<Finding, 'kind' | 'table' | 'id' | 'path' | 'expectedSize' | 'actualSize'>): Finding {
  return { expectedDigest: '', actualDigest: '', updatedAt: null, ...p };
}

/**
 * Verifies the Paste data directory rooted at dataDir (Go: verify.Run).
 *
 * dataDir must be a copy. SQLite will replay any WAL it finds, which writes
 * to the tree -- necessary, because rows committed only to the WAL are still
 * committed and skipping them would under-report.
 */
export function run(dataDir: string): Report {
  const dbPath = path.join(dataDir, 'paste.sqlite');
  try {
    fs.statSync(dbPath);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    const detail = err.code === 'ENOENT' ? `stat ${dbPath}: no such file or directory` : err.message;
    throw new Error(`no paste.sqlite in ${dataDir}: ${detail}`);
  }

  // Same journal mode and busy timeout the product opens with, so the WAL is
  // replayed rather than ignored.
  const db = new Database(dbPath);
  try {
    db.pragma('busy_timeout = 5000');
    db.pragma('journal_mode = WAL');

    const report = new Report();
    // FIRST, because a corrupt database must be reported as that. Without it
    // a damaged page reads as thousands of mismatched rows and buries the
    // cause.
    try {
      report.integrityCheck = String(db.pragma('integrity_check', { simple: true }));
    } catch (e) {
      throw new Error(`integrity_check: ${(e as Error).message}`);
    }
    if (report.integrityCheck !== 'ok') return report;

    const referenced = new Set<string>();
    checkPastes(db, dataDir, report, referenced);
    checkAttachments(db, dataDir, report, referenced);
    collectUnreferenced(dataDir, report, referenced);
    return report;
  } finally {
    db.close();
  }
}

/** Mirrors Store.blobPathFor; empty ref = legacy path named after the paste. */
export function blobPath(dataDir: string, id: string): string {
  return blobPathFor(dataDir, id, '');
}

/**
 * Mirrors Store.blobPathFor. An empty ref is the legacy identity -- the blob
 * named after the paste itself -- and a non-empty one names the version the
 * row commits to. The verifier follows the row for the same reason the
 * product does: the row is what says which bytes are live.
 */
export function blobPathFor(dataDir: string, id: string, ref: string): string {
  const prefix = id.length >= 2 ? id.slice(0, 2).toLowerCase() : id;
  return path.join(dataDir, 'blobs', prefix, ref !== '' ? ref : id);
}

/** Mirrors Store.attachmentPath, for the same reason. */
export function attachmentPath(dataDir: string, pasteId: string, name: string): string {
  return attachmentPathFor(dataDir, pasteId, name, '');
}

export function attachmentPathFor(dataDir: string, pasteId: string, name: string, ref: string): string {
  const prefix = pasteId.length >= 2 ? pasteId.slice(0, 2).toLowerCase() : pasteId;
  return path.join(dataDir, 'attachments', prefix, pasteId, ref !== '' ? ref : name);
}

/** Mirrors the product's pasteObjectKey: pastes/<id>/<ref, or the id>. */
export function pasteObjectKeyFor(id: string, ref: string): string {
  return `pastes/${id}/${ref !== '' ? ref : id}`;
}

/** Mirrors the product's attachmentObjectKey: attachments/<id>/<ref, or the name>. */
export function attachmentObjectKeyFor(pasteId: string, name: string, ref: string): string {
  return `attachments/${pasteId}/${ref !== '' ? ref : name}`;
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  return (db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as { name: string }[]).some((r) => r.name === column);
}

/** "storage" for a tree that has the column; 'fs' for one from before it. */
function storageExpr(db: Database.Database, table: string): string {
  return hasColumn(db, table, 'storage') ? "COALESCE(storage, 'fs')" : "'fs'";
}

function statOrNull(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

function unixOrNull(seconds: number): Date | null {
  return seconds <= 0 ? null : new Date(seconds * 1000);
}

function checkPastes(db: Database.Database, dataDir: string, report: Report, referenced: Set<string>): void {
  type Row = { id: string; size: number; updated: number; ref: string; storage: string };
  let rows: Iterable<Row>;
  try {
    rows = db
      .prepare(`SELECT id, size, COALESCE(updated_at, 0) AS updated, COALESCE(blob_ref, '') AS ref, ${storageExpr(db, 'pastes')} AS storage FROM pastes`)
      .iterate() as Iterable<Row>;
  } catch (e) {
    throw new Error(`enumerate pastes: ${(e as Error).message}`);
  }
  for (const r of rows) {
    report.pastesChecked++;
    if (r.storage === 's3') {
      report.objectRows.push({
        table: 'pastes', id: r.id, key: pasteObjectKeyFor(r.id, r.ref), expectedSize: r.size, expectedDigest: '',
        updatedAt: unixOrNull(r.updated),
      });
      continue;
    }
    const p = blobPathFor(dataDir, r.id, r.ref);
    referenced.add(p);
    const info = statOrNull(p);
    if (info === null) {
      report.findings.push(finding({
        kind: KIND_MISSING, table: 'pastes', id: r.id, path: p,
        expectedSize: r.size, actualSize: -1, updatedAt: unixOrNull(r.updated),
      }));
      continue;
    }
    // A pastes row carries no digest, so size is the whole check available
    // here. It is exactly the field the edit path updates after replacing the
    // blob, which is what makes it the one that catches that race.
    if (info.size !== r.size) {
      report.findings.push(finding({
        kind: KIND_SIZE_MISMATCH, table: 'pastes', id: r.id, path: p,
        expectedSize: r.size, actualSize: info.size, updatedAt: unixOrNull(r.updated),
      }));
    }
  }
}

function checkAttachments(db: Database.Database, dataDir: string, report: Report, referenced: Set<string>): void {
  type Row = { paste_id: string; name: string; size: number; sha256: string; ref: string; storage: string };
  let rows: Iterable<Row>;
  try {
    rows = db
      .prepare(`SELECT paste_id, name, size, sha256, COALESCE(blob_ref, '') AS ref, ${storageExpr(db, 'attachments')} AS storage FROM attachments`)
      .iterate() as Iterable<Row>;
  } catch (e) {
    // A tree predating the attachments table is not damaged, it simply has
    // no attachments to check.
    if ((e as Error).message.includes('no such table')) return;
    throw new Error(`enumerate attachments: ${(e as Error).message}`);
  }
  for (const r of rows) {
    report.attachmentsChecked++;
    const id = `${r.paste_id}/${r.name}`;
    if (r.storage === 's3') {
      report.objectRows.push({
        table: 'attachments', id, key: attachmentObjectKeyFor(r.paste_id, r.name, r.ref), expectedSize: r.size,
        expectedDigest: r.sha256, updatedAt: null,
      });
      continue;
    }
    const p = attachmentPathFor(dataDir, r.paste_id, r.name, r.ref);
    referenced.add(p);
    const info = statOrNull(p);
    if (info === null) {
      report.findings.push(finding({ kind: KIND_MISSING, table: 'attachments', id, path: p, expectedSize: r.size, actualSize: -1 }));
      continue;
    }
    if (info.size !== r.size) {
      report.findings.push(finding({ kind: KIND_SIZE_MISMATCH, table: 'attachments', id, path: p, expectedSize: r.size, actualSize: info.size }));
      continue;
    }
    // Only reached when the size already agrees, which is what makes this
    // worth the read: an overwrite with same-length content is invisible to
    // every check except the digest.
    const actual = hashFile(p);
    if (actual.toLowerCase() !== String(r.sha256).toLowerCase()) {
      report.findings.push(finding({
        kind: KIND_DIGEST_MISMATCH, table: 'attachments', id, path: p,
        expectedSize: r.size, actualSize: info.size, expectedDigest: r.sha256, actualDigest: actual,
      }));
    }
  }
}

/**
 * Checks every row run() set aside against the object store: the object
 * must exist at the committed size and, for an attachment, hash to the
 * committed digest. Findings join the report's, with path "s3:<key>". A
 * store that cannot be reached throws: "could not tell" is not "missing".
 */
export async function checkObjects(report: Report, objects: ObjectStore): Promise<void> {
  for (const r of report.objectRows) {
    const where = `s3:${r.key}`;
    const head = await objects.head(r.key);
    report.objectsChecked++;
    if (head === null) {
      report.findings.push(finding({
        kind: KIND_MISSING, table: r.table, id: r.id, path: where, expectedSize: r.expectedSize, actualSize: -1, updatedAt: r.updatedAt,
      }));
      continue;
    }
    if (head.size !== r.expectedSize) {
      report.findings.push(finding({
        kind: KIND_SIZE_MISMATCH, table: r.table, id: r.id, path: where, expectedSize: r.expectedSize, actualSize: head.size,
        updatedAt: r.updatedAt,
      }));
      continue;
    }
    if (r.expectedDigest === '') continue;
    const h = createHash('sha256');
    const reader = (await objects.get(r.key)).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      h.update(value);
    }
    const actual = h.digest('hex');
    if (actual !== r.expectedDigest.toLowerCase()) {
      report.findings.push(finding({
        kind: KIND_DIGEST_MISMATCH, table: r.table, id: r.id, path: where, expectedSize: r.expectedSize, actualSize: head.size,
        expectedDigest: r.expectedDigest, actualDigest: actual,
      }));
    }
  }
}

/** Read-only orphan inventory. Audit an idle store, since in-flight puts have no row yet. */
export async function collectUnreferencedObjects(report: Report, objects: ObjectStore): Promise<void> {
  if (!objects.listKeys) throw new Error('object store does not support inventory');
  const referenced = new Set(report.objectRows.map((r) => r.key));
  report.unreferencedObjects = [];
  for (const prefix of ['pastes/', 'attachments/']) {
    for await (const key of objects.listKeys(prefix)) {
      if (!referenced.has(key)) report.unreferencedObjects.push(key);
    }
  }
}

function hashFile(p: string): string {
  const h = createHash('sha256');
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 16);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

// Lexical walk, like filepath.WalkDir.
function walk(dir: string, visit: (file: string, name: string) => void): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const d of entries) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) walk(p, visit);
    else visit(p, d.name);
  }
}

/**
 * Walks the blob and attachment trees for files no row points at. These are
 * reported, never counted as damage: every deletion path removes the row
 * first, so residue here is the documented orphan class.
 */
function collectUnreferenced(dataDir: string, report: Report, referenced: Set<string>): void {
  for (const dir of ['blobs', 'attachments']) {
    walk(path.join(dataDir, dir), (p, name) => {
      // A crashed write leaves its temporary behind. It is unreferenced by
      // construction and naming it as an orphan would be noise.
      if (name.startsWith('.tmp-')) return;
      if (!referenced.has(p)) report.unreferencedBlobs.push(path.relative(dataDir, p));
    });
  }
}
