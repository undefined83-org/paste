// API readback for a restore drill (paste#5, acceptance: "historical plus
// acknowledged pre-backup canaries are readable"). The file checks in verify.ts
// prove each committed row's bytes are on disk; this proves a server started
// from the exact image against the restored tree actually serves them. It
// reads every named canary and an even spread of historical pastes through
// the public raw routes and compares each response with the bytes on disk.
//
// Only what an anonymous reader may fetch is sampled: public or unlisted, not
// expired, no password. A canary outside that set is a failure, not a skip --
// the drill must create its canary unlisted, and a canary it cannot read
// proves nothing.
//
// Self-contained like verify.ts: its own SQL and its own blob layout (shared
// via verify.ts's mirrors), never the product's store.
//
// A paste whose bytes are in the object store (paste#21) has no file to hash:
// its target carries the object key and an empty expectedSha256, which
// expectFromObjects() fills from the bucket. A target still without a digest
// is compared by size only, and its result says so.
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { blobPathFor, pasteObjectKeyFor } from './verify';
import type { ObjectStore } from './storage/objects';

export type Reason = 'canary' | 'sample';

export interface Target {
  reason: Reason;
  pasteId: string;
  /** Set for an attachment. */
  name?: string;
  /** Path below the server's base URL. */
  urlPath: string;
  expectedSize: number;
  /** '' until known: a paste on the object store, before expectFromObjects. */
  expectedSha256: string;
  /** Set when the paste's bytes are in the object store. */
  objectKey?: string;
}

export interface Result extends Target {
  ok: boolean;
  status: number;
  actualSize?: number;
  actualSha256?: string;
  /** Why it failed, when it did. */
  problem?: string;
  /** Only the size could be compared: no digest was known. */
  sizeOnly?: boolean;
}

export interface Selection {
  targets: Target[];
  /** Canaries that are absent, or present but not readable anonymously, with why. */
  unreadableCanaries: { id: string; why: string }[];
}

interface PasteRow {
  id: string;
  size: number;
  ref: string;
  visibility: string;
  expires: number | null;
  protected: number;
  storage: string;
}

const sha256File = (p: string) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

function columns(db: Database.Database, table: string): Set<string> {
  return new Set((db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as { name: string }[]).map((r) => r.name));
}

/** Why an anonymous reader cannot fetch this paste, or null when they can. */
function unreadable(r: PasteRow, nowSec: number): string | null {
  // An unknown or empty visibility reads as unlisted, as the product does.
  if (r.visibility === 'private') return 'private';
  if (r.protected) return 'password-protected';
  if (r.expires !== null && r.expires <= nowSec) return 'expired';
  return null;
}

/** `count` indexes spread evenly over [0, n), first and last included. */
export function spread(n: number, count: number): number[] {
  if (count <= 0 || n === 0) return [];
  if (count >= n) return [...Array(n).keys()];
  if (count === 1) return [0];
  return [...new Set(Array.from({ length: count }, (_, k) => Math.round((k * (n - 1)) / (count - 1))))];
}

export function selectTargets(dataDir: string, canaries: string[], sample: number, now = new Date()): Selection {
  const db = new Database(path.join(dataDir, 'paste.sqlite'));
  try {
    db.pragma('busy_timeout = 5000');
    const cols = columns(db, 'pastes');
    const vis = cols.has('visibility') ? "COALESCE(visibility, '')" : "''";
    const ref = cols.has('blob_ref') ? "COALESCE(blob_ref, '')" : "''";
    const prot = cols.has('password_hash') ? "(COALESCE(password_hash, '') <> '')" : '0';
    const storage = cols.has('storage') ? "COALESCE(storage, 'fs')" : "'fs'";
    const rows = db
      .prepare(
        `SELECT id, size, ${ref} AS ref, ${vis} AS visibility, expires_at AS expires, ` +
          `${prot} AS protected, ${storage} AS storage FROM pastes ORDER BY created_at, id`,
      )
      .all() as PasteRow[];
    const atts = db.prepare(`SELECT name, size, sha256 FROM attachments WHERE paste_id = ? ORDER BY name`);
    const nowSec = Math.floor(now.getTime() / 1000);

    const targets: Target[] = [];
    const add = (r: PasteRow, reason: Reason, allAttachments: boolean) => {
      const onObjects = r.storage === 's3';
      targets.push({
        reason, pasteId: r.id, urlPath: `/${encodeURIComponent(r.id)}/raw`, expectedSize: r.size,
        expectedSha256: onObjects ? '' : sha256File(blobPathFor(dataDir, r.id, r.ref)),
        ...(onObjects ? { objectKey: pasteObjectKeyFor(r.id, r.ref) } : {}),
      });
      const list = atts.all(r.id) as { name: string; size: number; sha256: string }[];
      for (const a of allAttachments ? list : list.slice(0, 1)) {
        targets.push({
          reason, pasteId: r.id, name: a.name, urlPath: `/${encodeURIComponent(r.id)}/files/${encodeURIComponent(a.name)}`,
          expectedSize: a.size, expectedSha256: a.sha256,
        });
      }
    };

    const byId = new Map(rows.map((r) => [r.id, r]));
    const unreadableCanaries: Selection['unreadableCanaries'] = [];
    for (const id of canaries) {
      const r = byId.get(id);
      if (!r) {
        unreadableCanaries.push({ id, why: 'not in the restored database' });
        continue;
      }
      const why = unreadable(r, nowSec);
      if (why) unreadableCanaries.push({ id, why });
      else add(r, 'canary', true);
    }
    const readable = rows.filter((r) => !canaries.includes(r.id) && unreadable(r, nowSec) === null);
    for (const i of spread(readable.length, sample)) add(readable[i], 'sample', false);
    return { targets, unreadableCanaries };
  } finally {
    db.close();
  }
}

/** Fills each object-store target's expected digest from the bucket. */
export async function expectFromObjects(targets: Target[], objects: ObjectStore): Promise<void> {
  for (const t of targets) {
    if (!t.objectKey || t.expectedSha256 !== '') continue;
    const h = createHash('sha256');
    const reader = (await objects.get(t.objectKey)).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      h.update(value);
    }
    t.expectedSha256 = h.digest('hex');
  }
}

/** Fetches each target from `base` and compares it with the bytes on disk. */
export async function readBack(base: string, targets: Target[], fetchFn: typeof fetch = fetch): Promise<Result[]> {
  const root = base.replace(/\/+$/, '');
  const out: Result[] = [];
  for (const t of targets) {
    let res: Response;
    try {
      res = await fetchFn(root + t.urlPath, { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      out.push({ ...t, ok: false, status: 0, problem: `request failed: ${e instanceof Error ? e.message : String(e)}` });
      continue;
    }
    const body = Buffer.from(await res.arrayBuffer());
    const actualSha256 = createHash('sha256').update(body).digest('hex');
    const r: Result = { ...t, ok: false, status: res.status, actualSize: body.length, actualSha256 };
    if (res.status !== 200) r.problem = `status ${res.status}`;
    else if (body.length !== t.expectedSize) r.problem = `size ${body.length}, expected ${t.expectedSize}`;
    else if (t.expectedSha256 === '') r.ok = r.sizeOnly = true;
    else if (actualSha256 !== t.expectedSha256) r.problem = `sha256 ${actualSha256.slice(0, 12)}, expected ${t.expectedSha256.slice(0, 12)}`;
    else r.ok = true;
    out.push(r);
  }
  return out;
}
