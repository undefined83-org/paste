import type { SessionRecord, SessionStore as SDKSessionStore } from '@paste/auth';
// Paste metadata (SQLite) and blob persistence (filesystem)
// (Go: internal/storage/storage.go + attachments.go).
//
// Blobs live under <dataDir>/blobs/<aa>/<name>, <aa> = first two id chars
// lowercased. <name> is the paste id for legacy rows and "<id>.<digest16>"
// for everything written since content-addressing; the committed row's
// blob_ref says which. Attachments: <dataDir>/attachments/<aa>/<paste_id>/
// <name> (legacy) or <name>.<digest16>.
//
// Times are stored exactly as Go stores them: INTEGER unix seconds
// (time.Time.Unix()), read back as UTC Dates with second precision.
//
// Object store (paste#21): with an ObjectStore configured, attachment bytes
// and all paste bodies go to the bucket instead (keys in objects.ts). Each
// row's `storage` column says which backend holds its bytes, so both coexist
// while rows migrate. The backup contract's ordering holds for both: bytes are written and
// acknowledged before the row commits; on delete the row goes first and the
// bytes after, best-effort.
import { stderrLog, type Log } from '../logging';
import Database from 'better-sqlite3';
import { livePagesUp } from './live-migration';
import { tokenPolicyUp } from './token-migration';
import { GuessLimits, guessLimitsUp } from './guess-limits';
import { IdempotencyStore, idempotencyUp } from './idempotency';
import { CONVERSIONS_V1, conversionsUp } from './conversion-migration';
import { parseTokenPolicy, parseTokenScopes, PROVISION_SCOPE, type TokenPolicy } from '../auth/token-policy';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BlobFile } from './blobfile';
import {
  CONVERSION_STATUSES,
  PASTE_KINDS,
  STORAGE_BACKENDS,
  type StoreMetricsSnapshot,
} from '../metrics';
import { effectiveContentType } from './mime';
import type { MediaFacts } from '../media';
import {
  STORAGE_FS,
  STORAGE_S3,
  attachmentObjectKey,
  pasteObjectKey,
  type ByteRange,
  type ObjectStore,
  type StorageBackend,
} from './objects';
import {
  ConflictError,
  NameTakenError,
  ExpiredError,
  LOCAL_USER_ID_PREFIX,
  KIND_TEXT,
  KIND_VIDEO,
  NotFoundError,
  StorageError,
  USER_SOURCE_GITLAB,
  USER_SOURCE_LOCAL,
  normalizeVisibility,
  validateAttachmentName,
  type APIToken,
  type Attachment,
  type BlobWrite,
  type ConsumeViewResult,
  type Conversion,
  type ConversionJob,
  type ConversionOutMeta,
  type ConversionStatus,
  type ListOpts,
  type Paste,
  type PasteInput,
  type PasteKind,
  type QueueEntry,
  type User,
  type UserInput,
  type UserStats,
} from './types';

/** Filename Go opens under DATA_DIR. */
export const DB_FILENAME = 'paste.sqlite';
/** How stale a token's last_used may get before a lookup rewrites it (seconds). */
const LAST_USED_RESOLUTION_S = 60;

export type BlobSource = Uint8Array | string;
export type StreamSource = AsyncIterable<Uint8Array> | Iterable<Uint8Array> | ReadableStream<Uint8Array>;

// ---- time helpers (Go: t.Unix() / time.Unix(n, 0).UTC()) ----
const toUnix = (d: Date): number => Math.floor(d.getTime() / 1000);
const nowUnix = (): number => Math.floor(Date.now() / 1000);
const fromUnix = (n: number): Date => new Date(n * 1000);
const fromUnixNull = (n: number | null | undefined): Date | null => (n == null ? null : fromUnix(n));

const str = (v: unknown): string => (v == null ? '' : String(v));

function toBuffer(data: BlobSource): Buffer {
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function isEnoent(e: unknown): boolean {
  return (e as NodeJS.ErrnoException)?.code === 'ENOENT';
}

/** A sync, file-only read reached a row whose bytes are in the object store. */
function onObjectStore(): StorageError {
  return new StorageError('storage: bytes are in the object store');
}

/** Go: validBlobRef — the one place a DB value becomes a path segment. */
function validBlobRef(ref: string): boolean {
  if (ref === '' || ref === '.' || ref === '..' || /[/\\]/.test(ref)) return false;
  return /^[a-zA-Z0-9._-]+$/.test(ref);
}

/** Go: newBlobRef — "<id>.<first 16 hex of sha256>". */
function newBlobRef(id: string, digestHex: string): string {
  return id + '.' + digestHex.slice(0, 16);
}

function shardPrefix(id: string): string {
  return id.length >= 2 ? id.slice(0, 2).toLowerCase() : id;
}

/** os.CreateTemp(dir, ".tmp-*"): O_EXCL, mode 0600. */
function createTemp(dir: string): { fd: number; name: string } {
  for (let i = 0; i < 10000; i++) {
    const name = path.join(dir, `.tmp-${randomInt(0, 2 ** 32 - 1)}`);
    try {
      const fd = fs.openSync(name, 'wx', 0o600);
      return { fd, name };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw e;
    }
  }
  throw new Error('storage: could not create temp file');
}

function removeQuiet(p: string): void {
  try {
    fs.unlinkSync(p);
  } catch {
    // ignore
  }
}

function writeAllSync(fd: number, buf: Buffer): void {
  let off = 0;
  while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
}

async function* iterate(src: StreamSource): AsyncIterable<Uint8Array> {
  if (typeof (src as ReadableStream<Uint8Array>).getReader === 'function') {
    const reader = (src as ReadableStream<Uint8Array>).getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield value;
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    yield* src as AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  }
}

interface TmpWrite {
  tmp: string;
  size: number;
  digestHex: string;
  /** base64 MD5, for the object store's Content-MD5 check. */
  md5: string;
}

/** Stream into a temp file in dir, hashing as we go (Go: io.Copy + MultiWriter). */
function writeTempSync(dir: string, data: BlobSource): TmpWrite {
  const buf = toBuffer(data);
  const { fd, name } = createTemp(dir);
  try {
    writeAllSync(fd, buf);
    fs.closeSync(fd);
  } catch (e) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    removeQuiet(name);
    throw e;
  }
  return {
    tmp: name, size: buf.length,
    digestHex: createHash('sha256').update(buf).digest('hex'), md5: createHash('md5').update(buf).digest('base64'),
  };
}

async function writeTempStream(dir: string, src: StreamSource, limit?: number, signal?: AbortSignal): Promise<TmpWrite> {
  signal?.throwIfAborted();
  const { fd, name } = createTemp(dir);
  const h = createHash('sha256');
  const m = createHash('md5');
  let n = 0;
  try {
    for await (const chunk of iterate(src)) {
      signal?.throwIfAborted();
      let b = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (limit !== undefined) {
        const room = limit - n;
        if (room <= 0) break;
        if (b.length > room) b = b.subarray(0, room);
      }
      writeAllSync(fd, b);
      h.update(b);
      m.update(b);
      n += b.length;
      if (limit !== undefined && n >= limit) break;
    }
    fs.closeSync(fd);
  } catch (e) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    removeQuiet(name);
    throw e;
  }
  return { tmp: name, size: n, digestHex: h.digest('hex'), md5: m.digest('base64') };
}

const PASTE_COLS =
  'id, kind, filename, content_type, size, language, visibility, owner_id, owner_name, ' +
  'created_at, updated_at, expires_at, blob_ref, password_hash, password_generated, ' +
  'storage, live, max_views, views_used, encrypted';
const USER_COLS = 'id, username, email, name, avatar_url, is_admin, source, created_at, deactivated_at, provisioned_by';
/** paste-admin relink-user outcome: what moved (or would move, on a dry run). */
export interface RelinkResult {
  pastes: number;
  tokens: number;
  dryRun: boolean;
}

/** Store.signInGitLab outcome. */
export interface SignInResult {
  userId: string;
  /** First sign-in of this (issuer, subject). */
  created: boolean;
  /** A stale row that held the username, and the name it holds now. */
  movedAside: { id: string; username: string } | null;
}

/** A sign-in whose username a local account holds (paste#19). */
export class UsernameReservedError extends Error {
  constructor(readonly username: string) {
    super(`username ${JSON.stringify(username)} belongs to a local account`);
  }
}

/**
 * A sign-in whose (issuer, subject) row is deactivated (paste#23). Refused
 * before anything changes: a deactivated identity must not move another
 * row's username aside, and its session would only resolve to anonymous.
 */
export class DeactivatedUserError extends Error {
  constructor(readonly userId: string) {
    super(`user ${JSON.stringify(userId)} is deactivated`);
  }
}

/** Store.defaultExpiryPlan outcome (paste#11). Bytes count each paste and its attachments. */
export interface ExpiryPlan {
  from: 'created' | 'now';
  days: number;
  all: { pastes: number; bytes: number };
  permanent: { pastes: number; bytes: number };
  /** Permanent pastes whose new expiry is already past: the purge deletes them next. */
  expireNow: { pastes: number; bytes: number };
  expireNowByOwner: Record<string, { pastes: number; bytes: number }>;
  applied: number;
}

/** Thrown inside a transaction to roll a dry run back. */
class DryRunRollback extends Error {}

const ATTACH_COLS = 'paste_id, name, content_type, size, sha256, created_at, blob_ref, storage';
const CONV_COLS =
  'id, paste_id, name, blob_ref, target, options, source_format, owner_id, status, progress, out_name, out_size, out_meta, error, created_at, updated_at, queued_at, started_at, ended_at, lease_owner, lease_until';
/** A new conversion job's id: 16 hex characters. */
export const newJobId = (): string => randomBytes(8).toString('hex');
const ENDED: readonly ConversionStatus[] = ['done', 'failed', 'cancelled'];
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
function parseJSON<T>(v: unknown, fallback: T): T {
  if (typeof v !== 'string' || v === '') return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}

export type { Log } from '../logging';

export interface StoreOptions {
  /**
   * Where paste bodies and attachments are written; null or
   * absent = the data directory (OBJECT_STORE=fs). Also how rows already on
   * 's3' are read and deleted.
   */
  objects?: ObjectStore | null;
  /**
   * Whether NEW upload bytes go to `objects` (OBJECT_STORE=s3). Default:
   * true when `objects` is set. False keeps new writes on the data
   * directory while rows already on 's3' stay readable and deletable --
   * the rollback.
   */
  writeToObjects?: boolean;
  /** Receives best-effort failures (object deletes). Default: JSON on stderr. */
  log?: Log;
  /**
   * Reads what is inside an uploaded video (paste#9, $lib/server/media probeVideo). Called on
   * the staged or committed local file of every video paste and video attachment; null (the
   * default) stores no media facts, so unit tests never start ffprobe.
   */
  probe?: Probe | null;
}

/**
 * A conversion worker counts as up when its last heartbeat (every 10 s) is at most this old;
 * the same limit as its exec probe (worker-health.ts HEALTH_MAX_AGE_MS).
 */
export const WORKER_FRESH_MS = 60_000;

/** See StoreOptions.probe. `signal` (a conversion's output write) stops the probe. */
export type Probe = (file: string, signal?: AbortSignal) => Promise<MediaFacts | null>;

/**
 * One row's bytes, as paste-admin migrate-objects sees them: where they are
 * on disk, the key they get (or have) in the bucket, and what the row
 * commits to. `name` and `sha256` are '' for a pastes row.
 */
export interface MigrationRow {
  table: 'pastes' | 'attachments';
  /** Paste kind; absent for attachments. */
  kind?: string;
  pasteId: string;
  name: string;
  ref: string;
  size: number;
  sha256: string;
  localPath: string;
  key: string;
}

/** An object to delete once no row refers to it (see Store.dropObjects). */
interface ObjectRef {
  pasteId: string;
  key: string;
}


const backend = (v: unknown): StorageBackend => (v === STORAGE_S3 ? STORAGE_S3 : STORAGE_FS);

function isBlobSource(src: BlobSource | StreamSource): src is BlobSource {
  return typeof src === 'string' || src instanceof Uint8Array;
}

type Row = Record<string, unknown>;

function scanPaste(r: Row): Paste {
  return {
    id: str(r.id),
    kind: str(r.kind) as PasteKind,
    filename: str(r.filename),
    contentType: str(r.content_type),
    size: Number(r.size),
    language: str(r.language),
    visibility: normalizeVisibility(str(r.visibility)),
    ownerId: str(r.owner_id),
    ownerName: str(r.owner_name),
    createdAt: fromUnix(Number(r.created_at)),
    updatedAt: fromUnixNull(r.updated_at as number | null),
    expiresAt: fromUnixNull(r.expires_at as number | null),
    blobRef: str(r.blob_ref),
    passwordHash: str(r.password_hash),
    passwordGenerated: Number(r.password_generated ?? 0) !== 0,
    live: Number(r.live ?? 0) !== 0,
    storage: backend(r.storage),
    maxViews: numOrNull(r.max_views),
    viewsUsed: Number(r.views_used ?? 0),
    encrypted: Number(r.encrypted ?? 0) !== 0,
  };
}

function scanUser(r: Row): User {
  return {
    id: str(r.id),
    username: str(r.username),
    email: str(r.email),
    name: str(r.name),
    avatarUrl: str(r.avatar_url),
    isAdmin: Number(r.is_admin) !== 0,
    source: str(r.source),
    createdAt: fromUnix(Number(r.created_at)),
    deactivatedAt: fromUnixNull(r.deactivated_at as number | null),
    provisionedBy: r.provisioned_by == null ? '' : str(r.provisioned_by),
  };
}

function scanToken(r: Row): APIToken {
  return {
    token: '',
    expiresAt: fromUnixNull(r.expires_at as number | null),
    scopes: parseTokenScopes(JSON.parse(str(r.scopes)), true),
    hash: str(r.hash),
    userId: str(r.user_id),
    name: str(r.name),
    createdAt: fromUnix(Number(r.created_at)),
    lastUsed: fromUnixNull(r.last_used as number | null),
  };
}

function scanAttachment(r: Row): Attachment {
  const name = str(r.name);
  return {
    pasteId: str(r.paste_id),
    name,
    contentType: effectiveContentType(str(r.content_type), name),
    size: Number(r.size),
    sha256: str(r.sha256),
    createdAt: fromUnix(Number(r.created_at)),
    blobRef: str(r.blob_ref),
    storage: backend(r.storage),
  };
}

function scanConversion(r: Row): ConversionJob {
  return {
    id: str(r.id),
    pasteId: str(r.paste_id),
    name: str(r.name),
    blobRef: str(r.blob_ref),
    target: str(r.target),
    options: parseJSON<Record<string, unknown>>(r.options, {}),
    sourceFormat: str(r.source_format),
    ownerId: str(r.owner_id),
    status: str(r.status) as ConversionStatus,
    progress: Number(r.progress),
    outName: str(r.out_name),
    outSize: numOrNull(r.out_size),
    outMeta: parseJSON<ConversionOutMeta | null>(r.out_meta, null),
    error: r.error === null || r.error === undefined ? undefined : str(r.error),
    createdAt: fromUnix(Number(r.created_at)),
    updatedAt: fromUnix(Number(r.updated_at)),
    queuedAt: Number(r.queued_at),
    startedAt: numOrNull(r.started_at),
    endedAt: numOrNull(r.ended_at),
    leaseOwner: r.lease_owner == null ? null : str(r.lease_owner),
    leaseUntil: numOrNull(r.lease_until),
  };
}

export class Store {
  /**
   * Object keys and filesystem paths with a write in flight, not yet
   * committed or discarded. A delete never touches one, so a paste
   * re-created under the same slug with the same bytes cannot lose them to
   * the cleanup of its predecessor.
   */
  private readonly pinned = new Map<string, number>();
  /** Object deletes in flight, so a new upload of the same key waits for them. */
  private readonly deleting = new Map<string, Promise<void>>();

  private constructor(
    private readonly db: Database.Database,
    /** Exposed read-only for tests (Go tests read s.blobDir). */
    readonly blobDir: string,
    readonly attachDir: string,
    /** Where uploads bound for the object store are staged (hashed) first. */
    private readonly stagingDir: string,
    /** The bucket client; null = no S3 settings. */
    readonly objects: ObjectStore | null,
    /** New upload bytes go to `objects` (OBJECT_STORE=s3). */
    readonly writesToObjects: boolean,
    private readonly log: Log,
    private readonly probe: Probe | null = null,
  ) {}

  private limits: GuessLimits | null = null;
  private idemp: IdempotencyStore | null = null;

  /** Password guess counts (paste#68), kept in this database. */
  get guesses(): GuessLimits {
    return (this.limits ??= new GuessLimits(this.db));
  }

  /** Atomic Idempotency-Key claims and cached 2xx replies (paste#78). */
  get idempotency(): IdempotencyStore {
    return (this.idemp ??= new IdempotencyStore(this.db));
  }

  /** Media facts probed for a paste version not yet committed, by `${id}\0${ref}` (paste#9). */
  private readonly pendingMedia = new Map<string, MediaFacts>();

  /**
   * Go: Open. Creates <dataDir>, blobs/, attachments/ (0755), opens
   * <dataDir>/paste.sqlite with WAL + busy_timeout=5000 + foreign_keys=on and
   * runs the idempotent migrations.
   */
  static open(dataDir: string, opts: StoreOptions = {}): Store {
    try {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o755 });
    } catch (e) {
      throw new Error(`mkdir data: ${(e as Error).message}`);
    }
    const blobDir = path.join(dataDir, 'blobs');
    try {
      fs.mkdirSync(blobDir, { recursive: true, mode: 0o755 });
    } catch (e) {
      throw new Error(`mkdir blobs: ${(e as Error).message}`);
    }
    const attachDir = path.join(dataDir, 'attachments');
    try {
      fs.mkdirSync(attachDir, { recursive: true, mode: 0o755 });
    } catch (e) {
      throw new Error(`mkdir attachments: ${(e as Error).message}`);
    }
    // Staged uploads for the object store live outside blobs/ and
    // attachments/, so verify-restore never walks them.
    const stagingDir = path.join(dataDir, 'staging');
    if (opts.objects) {
      try {
        fs.mkdirSync(stagingDir, { recursive: true, mode: 0o755 });
      } catch (e) {
        throw new Error(`mkdir staging: ${(e as Error).message}`);
      }
    }
    const db = new Database(path.join(dataDir, DB_FILENAME));
    try {
      // Same as go-sqlite3 DSN ?_journal=WAL&_busy_timeout=5000&_foreign_keys=on
      db.pragma('busy_timeout = 5000');
      db.pragma('journal_mode = WAL');
      db.pragma('foreign_keys = ON');
      const objects = opts.objects ?? null;
      const writes = objects !== null && (opts.writeToObjects ?? true);
      const s = new Store(db, blobDir, attachDir, stagingDir, objects, writes, opts.log ?? stderrLog, opts.probe ?? null);
      s.migrate();
      return s;
    } catch (e) {
      db.close();
      throw e;
    }
  }

  close(): void {
    this.db.close();
  }

  /**
   * Reads every table once so the first requests after a start do not wait on a cold volume.
   * Reads through SQLite only: opening and closing the file directly would drop SQLite's POSIX locks on it.
   * Returns the database size in bytes.
   */
  warm(): number {
    const tables = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'`)
      .pluck()
      .all() as string[];
    for (const t of tables) this.db.prepare(`SELECT count(*) FROM "${t.replaceAll('"', '""')}"`).pluck().get();
    return (
      (this.db.pragma('page_count', { simple: true }) as number) *
      (this.db.pragma('page_size', { simple: true }) as number)
    );
  }

  /**
   * Go: Ready. Read-only check that SQLite and the content directories are
   * readable. Throws on failure.
   */
  ready(): void {
    try {
      this.db.pragma('schema_version', { simple: true });
    } catch (e) {
      throw new Error(`sqlite: ${(e as Error).message}`);
    }
    for (const [name, p] of [['blobs', this.blobDir], ['attachments', this.attachDir]] as const) {
      let dir: fs.Dir;
      try {
        dir = fs.opendirSync(p);
      } catch (e) {
        throw new Error(`${name} directory: ${(e as Error).message}`);
      }
      let readErr: unknown = null;
      try {
        dir.readSync();
      } catch (e) {
        readErr = e;
      }
      let closeErr: unknown = null;
      try {
        dir.closeSync();
      } catch (e) {
        closeErr = e;
      }
      if (readErr) throw new Error(`${name} directory: ${(readErr as Error).message}`);
      if (closeErr) throw new Error(`${name} directory close: ${(closeErr as Error).message}`);
    }
  }

  private migrate(): void {
    this.db.exec(`
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    email TEXT,
    name TEXT,
    avatar_url TEXT,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pastes (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    filename TEXT,
    content_type TEXT,
    size INTEGER NOT NULL,
    language TEXT,
    owner_id TEXT,
    owner_name TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_pastes_owner ON pastes(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pastes_expires ON pastes(expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS api_tokens (
    hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT,
    created_at INTEGER NOT NULL,
    last_used INTEGER,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_tokens_user ON api_tokens(user_id);

-- Additive auth migration: old builds ignore both tables. Rollback may leave
-- them in place; no users, pastes, tokens or legacy oauth_state rows are changed.
CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    revoked_at INTEGER
);
-- Only hashes, never legacy cookie values. Retain until the upgrade window ends.
CREATE TABLE IF NOT EXISTS auth_legacy_consumed (
    cookie_hash TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS oauth_state (
    state TEXT PRIMARY KEY,
    code_verifier TEXT NOT NULL,
    redirect_to TEXT,
    created_at INTEGER NOT NULL
);

-- Attachments: a paste can carry zero or more named files in
-- addition to its primary blob. Used so a markdown report can
-- reference inline images via attachment://name without splitting
-- across multiple pastes. ON DELETE CASCADE so the rows go away
-- with the paste; the on-disk files are cleaned up separately by
-- DeletePaste -> removeAllAttachments.
CREATE TABLE IF NOT EXISTS attachments (
    paste_id     TEXT NOT NULL,
    name         TEXT NOT NULL,
    content_type TEXT,
    size         INTEGER NOT NULL,
    sha256       TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (paste_id, name),
    FOREIGN KEY (paste_id) REFERENCES pastes(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_attachments_paste ON attachments(paste_id);
-- What is inside each video version (paste#9): name '' is the paste's own bytes, else an
-- attachment. Keyed by the version's blob_ref, so an edit's new bytes get their own facts.
CREATE TABLE IF NOT EXISTS media (
    paste_id  TEXT NOT NULL,
    name      TEXT NOT NULL DEFAULT '',
    blob_ref  TEXT NOT NULL,
    facts     TEXT NOT NULL,
    probed_at INTEGER NOT NULL,
    PRIMARY KEY (paste_id, name, blob_ref),
    FOREIGN KEY (paste_id) REFERENCES pastes(id) ON DELETE CASCADE
);

-- Conversion workers that are up (paste#38): what each one's ffmpeg converts and how much
-- memory it has to spare, so a web process that runs no jobs (CONVERT_MODE=worker) can
-- answer /api/convert/formats and refuse an oversized video without starting ffmpeg itself.
-- A worker writes its row on start and every heartbeat and deletes it when it stops. Presence
-- only, rebuilt on every start: additive, older code ignores it, a rollback may leave it.
CREATE TABLE IF NOT EXISTS convert_workers (
    worker_id     TEXT PRIMARY KEY,
    caps          TEXT NOT NULL,
    memory_budget INTEGER,
    started_at    INTEGER NOT NULL,
    seen_at       INTEGER NOT NULL
);
`);
    // H.264 copies of videos many browsers cannot play (paste#9), generalised into conversion
    // jobs (paste#37): created in paste#9's shape, then rebuilt (conversion-migration.ts).
    this.db.exec(CONVERSIONS_V1);
    conversionsUp(this.db);
    tokenPolicyUp(this.db);
    guessLimitsUp(this.db);
    idempotencyUp(this.db);
    const userCols: [string, string][] = [
      ['is_admin', 'is_admin INTEGER NOT NULL DEFAULT 0'],
      ['source', `source TEXT NOT NULL DEFAULT '${USER_SOURCE_GITLAB}'`],
      ['deactivated_at', 'deactivated_at INTEGER'],
      // Id of the account whose provision token created this one (POST /api/provision/agents);
      // NULL for every other account. Nullable and unread by older code, so a rollback ignores it.
      ['provisioned_by', 'provisioned_by TEXT'],
      // Dead column from a removed feature; never read or written.
      ['claimed_by', 'claimed_by TEXT'],
      // GitLab identity = (issuer, subject): the instance's host and its user
      // id there (paste#17/#18). NULL on rows written before, whose numeric id
      // may come from the retired gitlab-old.example instance -- those are
      // never matched by a sign-in, only adopted or relinked by an
      // administrator after verification. Additive: older code ignores them.
      ['issuer', 'issuer TEXT'],
      ['subject', 'subject TEXT'],
    ];
    for (const [name, decl] of userCols) {
      try {
        this.addColumnIfMissing('users', name, decl);
      } catch (e) {
        throw new Error(`users.${name}: ${(e as Error).message}`);
      }
    }
    // When an agent's short session ends (apps-gitops#816); NULL for people. Older code ignores it.
    this.addColumnIfMissing('auth_sessions', 'expires_at', 'expires_at INTEGER');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_issuer_subject ON users(issuer, subject) WHERE issuer IS NOT NULL');
    livePagesUp(this.db);
    const pasteCols: [string, string][] = [
      ['visibility', "visibility TEXT NOT NULL DEFAULT 'unlisted'"],
      ['updated_at', 'updated_at INTEGER'],
      // Dead column from a removed feature; never read or written.
      ['agent_id', 'agent_id TEXT'],
      ['blob_ref', 'blob_ref TEXT'],
      // Password protection (paste#13). NULL = no password, so every row
      // written before the feature stays unprotected. Code that predates
      // the columns names its columns explicitly and ignores them, so a
      // rollback needs no down-migration.
      ['password_hash', 'password_hash TEXT'],
      ['password_generated', 'password_generated INTEGER NOT NULL DEFAULT 0'],
      // Where the bytes live (paste#21). Every earlier row is on the data
      // directory, which is what the default says. Older code ignores the
      // column -- and so cannot read a row whose bytes are on 's3'.
      ['storage', `storage TEXT NOT NULL DEFAULT '${STORAGE_FS}'`],
      // Burn-after-reading / view-limit links and browser E2EE (paste#40).
      ['max_views', 'max_views INTEGER'],
      ['views_used', 'views_used INTEGER NOT NULL DEFAULT 0'],
      ['encrypted', 'encrypted INTEGER NOT NULL DEFAULT 0'],
    ];
    for (const [name, decl] of pasteCols) {
      try {
        this.addColumnIfMissing('pastes', name, decl);
      } catch (e) {
        throw new Error(`pastes.${name}: ${(e as Error).message}`);
      }
    }
    try {
      this.addColumnIfMissing('attachments', 'blob_ref', 'blob_ref TEXT');
    } catch (e) {
      throw new Error(`attachments.blob_ref: ${(e as Error).message}`);
    }
    try {
      this.addColumnIfMissing('attachments', 'storage', `storage TEXT NOT NULL DEFAULT '${STORAGE_FS}'`);
    } catch (e) {
      throw new Error(`attachments.storage: ${(e as Error).message}`);
    }
    try {
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS idx_pastes_public ON pastes(visibility, created_at DESC) WHERE visibility = 'public'`,
      );
    } catch (e) {
      throw new Error(`idx_pastes_public: ${(e as Error).message}`);
    }
    // Drop legacy FTS5 table and delete trigger if upgrading from an older DB (paste#40).
    this.db.exec(`
DROP TRIGGER IF EXISTS pastes_fts_after_delete;
DROP TABLE IF EXISTS pastes_fts;`);
  }

  private addColumnIfMissing(table: string, column: string, decl: string): void {
    const has = () => (this.db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as { name: string }[]).some((r) => r.name === column);
    if (has()) return;
    try {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${decl}`);
    } catch (e) {
      // The app and the worker open the same file at the same moment after a release: the
      // other process may add the column between the check and the ALTER.
      if (!has()) throw e;
    }
  }

  // ---------------------------------------------------------------- blobs

  private blobPath(id: string): string {
    return path.join(this.blobDir, shardPrefix(id), id);
  }

  /** Go: blobPathFor. '' ref = legacy path at the paste's own id. */
  blobPathFor(id: string, ref: string): string {
    if (ref === '') return this.blobPath(id);
    if (!validBlobRef(ref)) throw new Error(`invalid blob ref ${JSON.stringify(ref)} for paste ${id}`);
    return path.join(this.blobDir, shardPrefix(id), ref);
  }

  private commitBlob(id: string, w: TmpWrite): BlobWrite {
    const ref = newBlobRef(id, w.digestHex);
    let final: string;
    try {
      final = this.blobPathFor(id, ref);
      fs.renameSync(w.tmp, final);
    } catch (e) {
      removeQuiet(w.tmp);
      throw e;
    }
    // Identical bytes reuse the same path. Keep it through another writer's
    // cleanup until this write commits or removeBlob abandons it.
    this.pin(final);
    return { ref, size: w.size, storage: STORAGE_FS };
  }

  /**
   * Go: PutBlob. Writes the bytes as a NEW version "<id>.<digest16>" and
   * returns the ref the row must commit to. Never overwrites live bytes.
   */
  putBlob(id: string, data: BlobSource): BlobWrite {
    const dir = path.dirname(this.blobPath(id));
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    return this.commitBlob(id, writeTempSync(dir, data));
  }

  /**
   * Streaming PutBlob. `limit`, when given, mirrors io.LimitReader: at most
   * `limit` bytes are read (Go's create path passes MaxBody+1 and then checks
   * size > MaxBody).
   */
  async putBlobStream(id: string, src: StreamSource, limit?: number): Promise<BlobWrite> {
    const dir = path.dirname(this.blobPath(id));
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    const w = await writeTempStream(dir, src, limit);
    return this.commitBlob(id, w);
  }

  /**
   * Writes a paste's bytes to the selected backend: the object
   * store when writesToObjects is set, else the data
   * directory as putBlob/putBlobStream. `limit` applies to a stream source
   * (see putBlobStream). Resolves once the bytes are durable -- for 's3',
   * acknowledged by the store -- with the ref and backend the row must
   * commit. An 's3' key stays protected from deletes until createPaste or
   * updatePaste commits it or removeBlob discards it.
   */
  async writePasteBytes(id: string, kind: string, src: BlobSource | StreamSource, limit?: number): Promise<BlobWrite> {
    if (!this.writesToObjects) {
      const bw = isBlobSource(src) ? this.putBlob(id, src) : await this.putBlobStream(id, src, limit);
      if (kind === KIND_VIDEO) await this.probePending(id, bw.ref, this.blobPathFor(id, bw.ref));
      return bw;
    }
    const w = isBlobSource(src) ? writeTempSync(this.stagingDir, src) : await writeTempStream(this.stagingDir, src, limit);
    try {
      const ref = newBlobRef(id, w.digestHex);
      if (kind === KIND_VIDEO) await this.probePending(id, ref, w.tmp);
      await this.upload(pasteObjectKey(id, ref), w);
      return { ref, size: w.size, storage: STORAGE_S3 };
    } finally {
      removeQuiet(w.tmp);
    }
  }

  /** Probes a video version's local file and keeps the facts until its row commits (paste#9). */
  private async probePending(id: string, ref: string, file: string): Promise<void> {
    if (!this.probe) return;
    const facts = await this.probe(file).catch((err: unknown) => {
      this.log.warn({ paste: id, err }, 'media_probe_failed');
      return null;
    });
    if (facts) this.pendingMedia.set(`${id}\0${ref}`, facts);
  }

  /** Stores the facts probed for a version once its row names it. */
  private commitMedia(pasteId: string, name: string, ref: string, facts?: MediaFacts | null): void {
    const key = `${pasteId}\0${ref}`;
    const f = facts ?? (name === '' ? this.pendingMedia.get(key) : undefined);
    if (name === '') this.pendingMedia.delete(key);
    if (!f) return;
    this.db
      .prepare('INSERT OR REPLACE INTO media (paste_id, name, blob_ref, facts, probed_at) VALUES (?, ?, ?, ?, ?)')
      .run(pasteId, name, ref, JSON.stringify(f), nowUnix());
  }

  /** The facts probed for a video version (paste#9); null when none were (not a video, no ffprobe, older upload). */
  getMedia(pasteId: string, name: string, ref: string): MediaFacts | null {
    const row = this.db.prepare('SELECT facts FROM media WHERE paste_id = ? AND name = ? AND blob_ref = ?').get(pasteId, name, ref) as Row | undefined;
    if (!row) return null;
    try {
      return JSON.parse(str(row.facts)) as MediaFacts;
    } catch {
      return null;
    }
  }

  // ---- conversion jobs (paste#9 H.264 copies; the engine since paste#37) ----

  /**
   * Records a job's whole state; the row is keyed by (source version, target). Fields the
   * caller leaves out get defaults: an H.264 job of the paste's owner, queued now.
   */
  putConversion(c: Conversion): void {
    const nowMs = Date.now();
    const ended = ENDED.includes(c.status) ? (c.endedAt ?? nowMs) : null;
    this.db
      .prepare(`INSERT INTO conversions (${CONV_COLS})
        VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, (SELECT owner_id FROM pastes WHERE id = ?), ''), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (paste_id, name, blob_ref, target) DO UPDATE SET id = COALESCE(?, conversions.id),
          options = excluded.options, source_format = excluded.source_format, owner_id = excluded.owner_id,
          status = excluded.status, progress = excluded.progress, out_name = excluded.out_name, out_size = excluded.out_size,
          out_meta = excluded.out_meta, error = excluded.error, updated_at = excluded.updated_at, queued_at = excluded.queued_at,
          started_at = excluded.started_at, ended_at = excluded.ended_at, lease_owner = excluded.lease_owner,
          lease_until = excluded.lease_until`)
      .run(
        c.id ?? newJobId(), c.pasteId, c.name, c.blobRef, c.target ?? 'h264', JSON.stringify(c.options ?? {}), c.sourceFormat ?? 'video',
        c.ownerId ?? null, c.pasteId, c.status, Math.round(c.progress), c.outName, c.outSize ?? null,
        c.outMeta ? JSON.stringify(c.outMeta) : null, c.error ?? null, Math.floor(c.createdAt.getTime() / 1000), nowUnix(),
        c.queuedAt ?? nowMs, c.startedAt ?? null, ended, c.leaseOwner ?? null, c.leaseUntil ?? null, c.id ?? null,
      );
  }

  /** The job for one source version and target ('h264' = paste#9's copy). */
  getConversion(pasteId: string, name: string, ref: string, target = 'h264'): ConversionJob | null {
    const row = this.db
      .prepare(`SELECT ${CONV_COLS} FROM conversions WHERE paste_id = ? AND name = ? AND blob_ref = ? AND target = ?`)
      .get(pasteId, name, ref, target) as Row | undefined;
    return row ? scanConversion(row) : null;
  }

  /** A paste's H.264 copies (paste#9's view), oldest first. */
  listConversions(pasteId: string): ConversionJob[] {
    return (
      this.db.prepare(`SELECT ${CONV_COLS} FROM conversions WHERE paste_id = ? AND target = 'h264' ORDER BY created_at ASC, name ASC`).all(pasteId) as Row[]
    ).map(scanConversion);
  }

  /** Every job of a paste, any target, oldest first. */
  listJobs(pasteId: string): ConversionJob[] {
    return (this.db.prepare(`SELECT ${CONV_COLS} FROM conversions WHERE paste_id = ? ORDER BY queued_at ASC, id ASC`).all(pasteId) as Row[]).map(scanConversion);
  }

  /** Conversions a restart left unfinished, oldest first. */
  unfinishedConversions(): ConversionJob[] {
    return (this.db.prepare(`SELECT ${CONV_COLS} FROM conversions WHERE status IN ('queued', 'running') ORDER BY queued_at ASC, id ASC`).all() as Row[]).map(
      scanConversion,
    );
  }

  getJob(id: string): ConversionJob | null {
    const row = this.db.prepare(`SELECT ${CONV_COLS} FROM conversions WHERE id = ?`).get(id) as Row | undefined;
    return row ? scanConversion(row) : null;
  }

  /**
   * Runs `fn` in an IMMEDIATE transaction: it holds the write lock from its first read, so
   * another process sharing the database can't write between what `fn` reads and writes.
   */
  immediate<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  /** How many jobs a user has queued or running: the per-user cap. */
  countActiveJobs(ownerId: string): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM conversions WHERE owner_id = ? AND status IN ('queued', 'running')").get(ownerId) as Row).n);
  }

  /** 1-based place of a queued job (claim order: queued_at, then id); 0 when not queued. */
  queuePosition(id: string): number {
    const j = this.db.prepare('SELECT status, queued_at FROM conversions WHERE id = ?').get(id) as Row | undefined;
    if (!j || j.status !== 'queued') return 0;
    return Number(
      (
        this.db
          .prepare("SELECT COUNT(*) AS n FROM conversions WHERE status = 'queued' AND (queued_at < ? OR (queued_at = ? AND id <= ?))")
          .get(j.queued_at, j.queued_at, id) as Row
      ).n,
    );
  }

  /**
   * Claims the oldest queued job for `worker`, leased for `leaseMs`: the claim is in the
   * database, so another process sharing it (a worker Deployment, paste#38) can claim too.
   */
  claimNextJob(worker: string, leaseMs: number): ConversionJob | null {
    return this.db
      .transaction((): ConversionJob | null => {
        const row = this.db.prepare("SELECT id FROM conversions WHERE status = 'queued' ORDER BY queued_at ASC, id ASC LIMIT 1").get() as Row | undefined;
        if (!row) return null;
        const now = Date.now();
        this.db
          .prepare(`UPDATE conversions SET status = 'running', progress = 0, error = NULL, started_at = ?, ended_at = NULL,
            lease_owner = ?, lease_until = ?, updated_at = ? WHERE id = ? AND status = 'queued'`)
          .run(now, worker, now + leaseMs, nowUnix(), row.id);
        return this.getJob(str(row.id));
      })
      .immediate();
  }

  /**
   * Extends `worker`'s lease and records progress (0-100, when given). false = the job is no
   * longer the worker's to run: cancelled, failed by a sweep, the paste deleted, or the lease
   * already ran out (another worker's sweep may fail it any moment).
   */
  renewJobLease(id: string, worker: string, leaseMs: number, progress?: number): boolean {
    const now = Date.now();
    const r = this.db
      .prepare(`UPDATE conversions SET lease_until = ?, progress = COALESCE(?, progress), updated_at = ?
        WHERE id = ? AND status = 'running' AND lease_owner = ? AND lease_until >= ?`)
      .run(now + leaseMs, progress === undefined ? null : Math.round(progress), nowUnix(), id, worker, now);
    return r.changes > 0;
  }

  /** Ends a job `worker` holds on an unexpired lease; false = it does not (cancelled, expired), and nothing changed. */
  finishJob(
    id: string,
    worker: string,
    end: { status: 'done' | 'failed'; error?: string; outName?: string; outSize?: number; outMeta?: ConversionOutMeta | null },
  ): boolean {
    const now = Date.now();
    const r = this.db
      .prepare(`UPDATE conversions SET status = ?, progress = CASE WHEN ? = 'done' THEN 100 ELSE progress END, error = ?,
          out_name = COALESCE(?, out_name), out_size = ?, out_meta = ?, ended_at = ?, lease_owner = NULL, lease_until = NULL, updated_at = ?
        WHERE id = ? AND status = 'running' AND lease_owner = ? AND lease_until >= ?`)
      .run(
        end.status, end.status, end.error ?? null, end.outName ?? null, end.outSize ?? null, end.outMeta ? JSON.stringify(end.outMeta) : null,
        now, nowUnix(), id, worker, now,
      );
    return r.changes > 0;
  }

  /** Cancels a queued or running job; false = it had already ended. */
  cancelJob(id: string): boolean {
    const r = this.db
      .prepare(`UPDATE conversions SET status = 'cancelled', error = NULL, ended_at = ?, lease_owner = NULL, lease_until = NULL, updated_at = ?
        WHERE id = ? AND status IN ('queued', 'running')`)
      .run(Date.now(), nowUnix(), id);
    return r.changes > 0;
  }

  /**
   * Fails running jobs whose worker stopped renewing its lease (or never had one: a row from
   * before paste#37). Not re-run: a file that brought a worker down must not do it again.
   */
  failExpiredJobs(error: string, now = Date.now()): ConversionJob[] {
    return this.db
      .transaction(() => {
        const rows = (
          this.db.prepare(`SELECT ${CONV_COLS} FROM conversions WHERE status = 'running' AND (lease_until IS NULL OR lease_until < ?)`).all(now) as Row[]
        ).map(scanConversion);
        const upd = this.db.prepare(`UPDATE conversions SET status = 'failed', error = ?, ended_at = ?, lease_owner = NULL, lease_until = NULL, updated_at = ?
          WHERE id = ? AND status = 'running'`);
        for (const j of rows) upd.run(error, now, nowUnix(), j.id);
        return rows;
      })
      .immediate();
  }

  /** Whether a worker has anything to do: a queued job, or a running one whose lease ran out. */
  jobsWaiting(now = Date.now()): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM conversions WHERE status = 'queued' OR (status = 'running' AND (lease_until IS NULL OR lease_until < ?)) LIMIT 1")
        .get(now) !== undefined
    );
  }

  /**
   * Whether `worker` still holds a running job: false once it is cancelled, failed by a sweep,
   * deleted with its paste or released. A read, cheap enough to poll every second while ffmpeg
   * runs, so a cancel from another process stops it quickly (paste#38).
   */
  jobHeld(id: string, worker: string): boolean {
    return this.db.prepare("SELECT 1 FROM conversions WHERE id = ? AND status = 'running' AND lease_owner = ?").get(id, worker) !== undefined;
  }

  /**
   * Puts a job `worker` holds back in the queue, at its old place (queued_at is kept): the
   * worker is shutting down cleanly and the next one runs it. false = not the worker's.
   */
  releaseJob(id: string, worker: string): boolean {
    const r = this.db
      .prepare(`UPDATE conversions SET status = 'queued', progress = 0, started_at = NULL, lease_owner = NULL, lease_until = NULL, updated_at = ?
        WHERE id = ? AND status = 'running' AND lease_owner = ?`)
      .run(nowUnix(), id, worker);
    return r.changes > 0;
  }

  /**
   * Records that a conversion worker is up: its ffmpeg capabilities (JSON) and the memory it
   * has to spare (null = no limit). Rows not seen for an hour (workers that were killed) go.
   */
  heartbeatWorker(workerId: string, caps: string, memoryBudget: number | null, now = Date.now()): void {
    this.db.transaction(() => {
      this.db
        .prepare(`INSERT INTO convert_workers (worker_id, caps, memory_budget, started_at, seen_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (worker_id) DO UPDATE SET caps = excluded.caps, memory_budget = excluded.memory_budget, seen_at = excluded.seen_at`)
        .run(workerId, caps, memoryBudget, now, now);
      this.db.prepare('DELETE FROM convert_workers WHERE seen_at < ?').run(now - 60 * 60_000);
    })();
  }

  /** A worker stopped cleanly. */
  removeWorker(workerId: string): void {
    this.db.prepare('DELETE FROM convert_workers WHERE worker_id = ?').run(workerId);
  }

  /**
   * The worker seen last, if it was seen within `maxAgeMs` (WORKER_FRESH_MS): null when none
   * is up. A killed worker leaves its row behind until the hourly prune, so a row that old says
   * nothing about what can run now.
   */
  latestWorker(now = Date.now(), maxAgeMs = WORKER_FRESH_MS): { workerId: string; caps: string; memoryBudget: number | null; startedAt: number; seenAt: number } | null {
    const r = this.db
      .prepare('SELECT worker_id, caps, memory_budget, started_at, seen_at FROM convert_workers WHERE seen_at >= ? ORDER BY seen_at DESC, worker_id ASC LIMIT 1')
      .get(now - maxAgeMs) as Row | undefined;
    if (!r) return null;
    return {
      workerId: str(r.worker_id), caps: str(r.caps), memoryBudget: r.memory_budget === null ? null : Number(r.memory_budget),
      startedAt: Number(r.started_at), seenAt: Number(r.seen_at),
    };
  }

  /** The queue as everyone sees it: running and queued jobs, and those ended since `sinceMs`. */
  queueSnapshot(sinceMs: number): QueueEntry[] {
    const cols = CONV_COLS.split(', ').map((c) => `c.${c}`).join(', ');
    const rows = this.db
      .prepare(`SELECT ${cols}, p.owner_id AS p_owner_id, p.owner_name AS p_owner_name, p.visibility AS p_visibility,
          p.password_hash AS p_password_hash, p.filename AS p_filename
        FROM conversions c JOIN pastes p ON p.id = c.paste_id
        WHERE c.status IN ('queued', 'running') OR c.ended_at >= ?
        ORDER BY CASE c.status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END,
          CASE WHEN c.status IN ('queued', 'running') THEN c.queued_at ELSE -c.ended_at END ASC, c.id ASC`)
      .all(sinceMs) as Row[];
    return rows.map((r) => ({
      job: scanConversion(r),
      pasteOwnerId: str(r.p_owner_id),
      ownerName: str(r.p_owner_name),
      visibility: str(r.p_visibility),
      hasPassword: str(r.p_password_hash) !== '',
      fileName: str(r.name) === '' ? str(r.p_filename) : str(r.name),
    }));
  }

  /** Go: OpenBlob — resolves through the committed row. Caller must close. */
  openBlob(id: string): BlobFile {
    const row = this.db.prepare('SELECT blob_ref, storage FROM pastes WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw new NotFoundError();
    if (backend(row.storage) !== STORAGE_FS) throw onObjectStore();
    return this.openBlobRef(id, str(row.blob_ref));
  }

  /** Go: OpenBlobFor — for a caller that already read the row. */
  openBlobFor(p: Paste): BlobFile {
    if ((p.storage ?? STORAGE_FS) !== STORAGE_FS) throw onObjectStore();
    return this.openBlobRef(p.id, p.blobRef);
  }

  /**
   * A paste's committed bytes, or `range` of them, from whichever backend
   * the row names. Throws NotFoundError when the bytes are gone.
   */
  async openPasteContent(p: Paste, range?: ByteRange): Promise<ReadableStream<Uint8Array>> {
    if ((p.storage ?? STORAGE_FS) === STORAGE_S3) {
      return this.requireObjects().get(pasteObjectKey(p.id, p.blobRef), range);
    }
    return this.openBlobRef(p.id, p.blobRef).stream(undefined, range);
  }

  /** A bounded body read for renderers, editors, MCP and the search index. */
  async readPasteHead(p: Paste, limit: number): Promise<Buffer> {
    if ((p.storage ?? STORAGE_FS) === STORAGE_FS) {
      const f = this.openBlobFor(p);
      try { return f.readHead(limit); } finally { f.close(); }
    }
    const length = Math.min(p.size, limit);
    if (length <= 0) return Buffer.alloc(0);
    const reader = (await this.openPasteContent(p, { start: 0, end: length - 1 })).getReader();
    const chunks: Buffer[] = [];
    let remaining = length;
    try {
      while (remaining > 0) {
        const { done, value } = await reader.read();
        if (done) break;
        const b = Buffer.from(value.subarray(0, remaining));
        chunks.push(b);
        remaining -= b.length;
      }
    } finally {
      try { await reader.cancel(); } finally { reader.releaseLock(); }
    }
    return Buffer.concat(chunks);
  }

  private openBlobRef(id: string, ref: string): BlobFile {
    const p = this.blobPathFor(id, ref);
    try {
      return BlobFile.open(p);
    } catch (e) {
      if (isEnoent(e)) throw new NotFoundError();
      throw e;
    }
  }

  private unlinkBlobRef(id: string, ref: string): void {
    const p = this.blobPathFor(id, ref);
    if (this.pinned.has(p)) return;
    try {
      fs.unlinkSync(p);
    } catch (e) {
      if (isEnoent(e)) return;
      throw e;
    }
  }

  /**
   * Go: RemoveBlob — rollback of a staged write. Identical writes share a
   * ref, so preserve any version a committed row or another staged write
   * still holds. `storage` is the BlobWrite's backend.
   */
  async removeBlob(id: string, ref: string, storage: StorageBackend = STORAGE_FS): Promise<void> {
    this.pendingMedia.delete(`${id}\0${ref}`);
    this.unpin(this.stagedKey(id, ref, storage));
    if (storage === STORAGE_FS) {
      // A refused insert may have staged the winner's exact bytes. The row
      // check and unlink are synchronous, with no await between them.
      if (this.db.prepare('SELECT 1 FROM pastes WHERE id = ? AND blob_ref = ? AND storage = ?')
        .get(id, ref, STORAGE_FS)) return;
      this.unlinkBlobRef(id, ref);
      return;
    }
    await this.dropObjects([{ pasteId: id, key: pasteObjectKey(id, ref) }]);
  }

  /** The pin a staged paste version holds until it commits or is abandoned. */
  private stagedKey(id: string, ref: string, storage: StorageBackend): string {
    return storage === STORAGE_S3 ? pasteObjectKey(id, ref) : this.blobPathFor(id, ref);
  }

  // ------------------------------------------------------- object store

  private requireObjects(): ObjectStore {
    if (!this.objects) throw new StorageError('storage: bytes are in the object store, and no S3 settings are configured');
    return this.objects;
  }

  private pin(key: string): void {
    this.pinned.set(key, (this.pinned.get(key) ?? 0) + 1);
  }

  private unpin(key: string): void {
    const n = (this.pinned.get(key) ?? 0) - 1;
    if (n > 0) this.pinned.set(key, n);
    else this.pinned.delete(key);
  }

  /**
   * Uploads a staged write under `key` and resolves once the store has
   * acknowledged it. The key is pinned on success; the caller unpins it
   * after its row commits (or is abandoned).
   */
  private async upload(key: string, w: TmpWrite): Promise<void> {
    const objects = this.requireObjects();
    // A delete of this key still in flight (the same bytes under a re-used
    // slug) must land before this put, not after it.
    while (this.deleting.has(key)) await this.deleting.get(key);
    this.pin(key);
    try {
      await objects.put(key, w.tmp, w.size, w.md5);
    } catch (e) {
      this.unpin(key);
      throw e;
    }
  }

  /**
   * Uploads to a key no other write ever uses (a conversion attempt's own,
   * see addAttachmentStream ownObject), so nothing else can need it: no
   * pin, no waiting for deletes. The signal goes to the store, which aborts
   * the request, and rejects at once. Whenever the put does not succeed in
   * time -- rejected, aborted, or rejected after the store kept the bytes --
   * the key is deleted, without anyone waiting for that.
   */
  private async putOwnObject(pasteId: string, key: string, w: TmpWrite, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const put = this.requireObjects().put(key, w.tmp, w.size, w.md5, signal);
    let onAbort = () => {};
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal?.reason ?? new Error('aborted'));
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([put, aborted]);
    } catch (e) {
      // Now (a store that ignores the abort may never settle) and once the put settles (it may land after the first delete).
      if (signal?.aborted) this.forgetOwnObject(pasteId, key);
      this.forgetOwnObject(pasteId, key, put);
      throw e;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Best-effort delete of an attempt's own object (no row names it), after
   * `after` settles. Never awaited by the writer; a failure is logged and
   * leaves an orphan, which verify-restore -list-object-orphans lists.
   */
  private forgetOwnObject(pasteId: string, key: string, after: Promise<unknown> = Promise.resolve()): void {
    const objects = this.objects;
    if (!objects) return;
    void Promise.allSettled([after])
      .then(() => objects.delete(key))
      .catch((e: unknown) => {
        this.log.warn({ paste: pasteId, key, err: e }, 'object_delete_failed_orphaned');
      });
  }

  /** Object keys the committed rows of one paste point at. */
  private objectKeysInUse(pasteId: string): Set<string> {
    const keys = new Set<string>();
    const p = this.db.prepare('SELECT blob_ref FROM pastes WHERE id = ? AND storage = ?').get(pasteId, STORAGE_S3) as Row | undefined;
    if (p) keys.add(pasteObjectKey(pasteId, str(p.blob_ref)));
    const atts = this.db
      .prepare('SELECT name, blob_ref FROM attachments WHERE paste_id = ? AND storage = ?')
      .all(pasteId, STORAGE_S3) as Row[];
    for (const a of atts) keys.add(attachmentObjectKey(pasteId, str(a.name), str(a.blob_ref)));
    return keys;
  }

  /**
   * Best-effort delete of objects whose rows are already gone or repointed.
   * Never throws: a failure is logged and leaves an orphan, the safe
   * direction. Skips any key a committed row still names or a write in
   * flight holds -- checked synchronously just before each delete starts.
   */
  private async dropObjects(refs: ObjectRef[]): Promise<void> {
    for (const r of refs) {
      const inFlight = this.deleting.get(r.key);
      if (inFlight) {
        await inFlight;
        continue;
      }
      try {
        if (this.pinned.has(r.key) || this.objectKeysInUse(r.pasteId).has(r.key)) continue;
      } catch (e) {
        this.log.warn({ key: r.key, err: e }, 'object_delete_skipped_orphaned');
        continue;
      }
      if (!this.objects) {
        this.log.warn({ key: r.key }, 'object_left_without_s3_settings');
        continue;
      }
      const d = this.objects
        .delete(r.key)
        .catch((e: unknown) => {
          this.log.warn({ key: r.key, err: e }, 'object_delete_failed_orphaned');
        })
        .finally(() => this.deleting.delete(r.key));
      this.deleting.set(r.key, d);
      await d;
    }
  }

  /** The s3 attachment objects of a paste, read before its rows go. */
  private attachmentObjects(pasteId: string): ObjectRef[] {
    const rows = this.db
      .prepare('SELECT name, blob_ref FROM attachments WHERE paste_id = ? AND storage = ?')
      .all(pasteId, STORAGE_S3) as Row[];
    return rows.map((a) => ({ pasteId, key: attachmentObjectKey(pasteId, str(a.name), str(a.blob_ref)) }));
  }

  // --------------------------------------------------------------- pastes

  /**
   * Go: CreatePaste. Mutates p.createdAt (if unset), p.visibility and
   * p.storage (unset = 'fs'). The bytes must already be durable: p.blobRef
   * and p.storage come from putBlob/writePasteBytes.
   */
  createPaste(p: PasteInput): void {
    if (!p.blobRef) throw new Error('storage: CreatePaste requires BlobRef from PutBlob');
    const expires = p.expiresAt ? toUnix(p.expiresAt) : null;
    if (!p.createdAt) p.createdAt = new Date();
    p.visibility = normalizeVisibility(p.visibility);
    p.storage = backend(p.storage);
    p.maxViews = p.maxViews ?? null;
    p.viewsUsed = p.viewsUsed ?? 0;
    p.encrypted = !!p.encrypted;
    try {
      this.db
        .prepare(
          `INSERT INTO pastes(
            id, kind, filename, content_type, size, language, visibility, owner_id, owner_name,
            created_at, expires_at, blob_ref, password_hash, password_generated, storage, live,
            max_views, views_used, encrypted
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          p.id, str(p.kind), str(p.filename), str(p.contentType), p.size ?? 0, str(p.language),
          p.visibility, str(p.ownerId), str(p.ownerName), toUnix(p.createdAt), expires, p.blobRef,
          // The hash goes in with the row: a protected paste is never visible unprotected.
          p.passwordHash ? p.passwordHash : null, p.passwordHash && p.passwordGenerated ? 1 : 0,
          p.storage, p.live ? 1 : 0, p.maxViews, p.viewsUsed, p.encrypted ? 1 : 0,
        );
    } catch (e) {
      if (String((e as Error).message).includes('UNIQUE constraint failed')) throw new ConflictError();
      throw e;
    }
    this.commitMedia(p.id, '', p.blobRef);
    // Release once: a write that throws stays pinned for the caller's removeBlob.
    this.unpin(this.stagedKey(p.id, p.blobRef, p.storage));
  }

  livePagesEnabled(): boolean {
    return (this.db.prepare('SELECT enabled FROM live_page_settings WHERE id = 1').get() as { enabled: number }).enabled === 1;
  }

  setLivePagesEnabled(enabled: boolean): void {
    this.db.prepare('UPDATE live_page_settings SET enabled = ? WHERE id = 1').run(Number(enabled));
  }

  /** Go: PasteIDExists — regardless of expiry. */
  pasteIdExists(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM pastes WHERE id = ? LIMIT 1').get(id) !== undefined;
  }

  /**
   * Go: GetPaste. Throws NotFoundError, or ExpiredError (carrying the paste)
   * when the row exists but is past its expiry.
   */
  getPaste(id: string): Paste {
    const row = this.db.prepare(`SELECT ${PASTE_COLS} FROM pastes WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new NotFoundError();
    const p = scanPaste(row);
    if (p.expiresAt && Date.now() > p.expiresAt.getTime()) throw new ExpiredError(p);
    return p;
  }

  /**
   * Go: UpdatePaste. Rewrites the mutable fields, bumps updated_at to now if
   * p.updatedAt is unset, and removes the superseded blob version after the
   * row is committed (errors from that are ignored or, for an object,
   * logged). The row commits before the returned promise's first await.
   * Metadata-only callers pass hasStagedBlob=false so they do not release
   * another request's staging pin for the current ref.
   */
  async updatePaste(p: PasteInput, hasStagedBlob = true): Promise<void> {
    p.visibility = normalizeVisibility(p.visibility);
    p.storage = backend(p.storage);
    if (!p.updatedAt) p.updatedAt = new Date();
    const expires = p.expiresAt ? toUnix(p.expiresAt) : null;
    const ref = str(p.blobRef);
    const prevRow = this.db.prepare('SELECT blob_ref, storage FROM pastes WHERE id = ?').get(p.id) as Row | undefined;
    if (!prevRow) throw new NotFoundError();
    const previous = str(prevRow.blob_ref);
    const prevStorage = backend(prevRow.storage);
    const res = this.db
      .prepare(
        `UPDATE pastes
SET filename = ?, content_type = ?, size = ?, language = ?, visibility = ?,
    expires_at = ?, updated_at = ?, blob_ref = ?, storage = ?, live = COALESCE(?, live)
WHERE id = ?`,
      )
      .run(
        str(p.filename), str(p.contentType), p.size ?? 0, str(p.language), p.visibility,
        expires, toUnix(p.updatedAt), ref, p.storage, p.live === undefined ? null : Number(p.live), p.id,
      );
    if (res.changes === 0) throw new NotFoundError();
    if (ref !== '') this.commitMedia(p.id, '', ref);
    // Release once: a write that throws stays pinned for the caller's removeBlob.
    if (hasStagedBlob && ref !== '') this.unpin(this.stagedKey(p.id, ref, p.storage));
    if (previous === '' || (previous === ref && prevStorage === p.storage)) return;
    if (prevStorage === STORAGE_FS) {
      try {
        this.unlinkBlobRef(p.id, previous);
      } catch {
        // unreferenced blob; harmless
      }
    } else {
      try {
        await this.dropObjects([{ pasteId: p.id, key: pasteObjectKey(p.id, previous) }]);
      } catch {
        // The write committed and released its pin, so it must not report failure.
      }
    }
  }

  /**
   * Set (hash !== '') or remove (hash === '') a paste's password. Separate
   * from updatePaste so no content/metadata edit can drop a password by
   * accident.
   */
  setPastePassword(id: string, hash: string, generated: boolean): void {
    const res = this.db
      .prepare('UPDATE pastes SET password_hash = ?, password_generated = ? WHERE id = ?')
      .run(hash === '' ? null : hash, hash !== '' && generated ? 1 : 0, id);
    if (res.changes === 0) throw new NotFoundError();
  }

  /**
   * Atomically consumes one view on a paste (paste#40). Uses a single SQL
   * UPDATE ... RETURNING statement so concurrent callers never exceed max_views.
   * When `burned` is true, the caller reads bytes/metadata first and then calls
   * deletePaste(id) so the final response succeeds before storage is removed.
   */
  consumeView(id: string): ConsumeViewResult {
    const row = this.db
      .prepare(
        `UPDATE pastes
SET views_used = views_used + 1
WHERE id = ? AND (max_views IS NULL OR views_used < max_views)
RETURNING max_views, views_used`,
      )
      .get(id) as Row | undefined;
    if (!row) return { allowed: false, burned: false, remaining: 0 };
    const max = numOrNull(row.max_views);
    const used = Number(row.views_used);
    if (max === null) return { allowed: true, burned: false, remaining: null };
    return { allowed: true, burned: used >= max, remaining: Math.max(0, max - used) };
  }

  /**
   * Go: DeletePaste — row first, then blob, then attachment dir, then the
   * paste's objects (best-effort). The row is gone before the returned
   * promise's first await.
   */
  async deletePaste(id: string): Promise<void> {
    const row = this.db.prepare('SELECT blob_ref, storage FROM pastes WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw new NotFoundError();
    const objects = this.attachmentObjects(id);
    if (backend(row.storage) === STORAGE_S3) objects.unshift({ pasteId: id, key: pasteObjectKey(id, str(row.blob_ref)) });
    const res = this.db.prepare('DELETE FROM pastes WHERE id = ?').run(id);
    if (res.changes === 0) throw new NotFoundError();
    try {
      if (backend(row.storage) === STORAGE_FS) this.unlinkBlobRef(id, str(row.blob_ref));
      this.removeAllAttachments(id);
    } finally {
      await this.dropObjects(objects);
    }
  }

  /** Go: ListPastes. limit <= 0 or > 200 becomes 50. */
  listPastes(opts: ListOpts = {}): Paste[] {
    const trimmedQuery = (opts.query ?? '').trim();
    if (trimmedQuery !== '' && !opts.ownerId) return [];
    let limit = opts.limit ?? 0;
    if (limit <= 0 || limit > 200) limit = 50;
    let q = `SELECT ${PASTE_COLS}
FROM pastes
WHERE (expires_at IS NULL OR expires_at > ?)
  AND (max_views IS NULL OR views_used < max_views)`;
    const args: unknown[] = [nowUnix()];
    if (opts.ownerId) {
      q += ' AND owner_id = ?';
      args.push(opts.ownerId);
    }
    if (opts.visibility) {
      q += ' AND visibility = ?';
      args.push(opts.visibility);
    }
    if (opts.kind) {
      q += ' AND kind = ?';
      args.push(opts.kind);
    }
    if (trimmedQuery !== '') {
      const pat = `%${escapeLike(trimmedQuery.toLowerCase())}%`;
      q += " AND (lower(COALESCE(filename, '')) LIKE ? ESCAPE '\\' OR lower(id) LIKE ? ESCAPE '\\')";
      args.push(pat, pat);
    }
    if (opts.before) {
      q += ' AND (created_at < ? OR (created_at = ? AND id < ?))';
      args.push(opts.before.createdAt, opts.before.createdAt, opts.before.id);
    }
    q += ' ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?';
    args.push(limit, opts.offset ?? 0);
    return (this.db.prepare(q).all(...args) as Row[]).map(scanPaste);
  }

  /**
   * Owner-only filename/ID metadata filter (paste#40). Never reads paste body
   * text, never matches other users' pastes, and returns [] when viewerId or q
   * is empty. limit <= 0 or > 50 becomes 20.
   */
  searchPastes(q: string, viewerId: string, limit: number): Paste[] {
    const trimmed = q.trim();
    if (trimmed === '' || viewerId === '') return [];
    const capped = limit <= 0 || limit > 50 ? 20 : limit;
    const pat = `%${escapeLike(trimmed.toLowerCase())}%`;
    const rows = this.db
      .prepare(
        `SELECT ${PASTE_COLS}
FROM pastes
WHERE owner_id = ?
  AND (expires_at IS NULL OR expires_at > ?)
  AND (max_views IS NULL OR views_used < max_views)
  AND (lower(COALESCE(filename, '')) LIKE ? ESCAPE '\\' OR lower(id) LIKE ? ESCAPE '\\')
ORDER BY created_at DESC, id DESC
LIMIT ?`,
      )
      .all(viewerId, nowUnix(), pat, pat, capped) as Row[];
    return rows.map(scanPaste);
  }

  /**
   * Go: PurgeExpired — row before bytes, per paste: its blob, its
   * attachment directory and its objects (best-effort). Returns the count
   * removed.
   */
  /**
   * paste#11: giving every permanent paste an expiry of `days` days, counted from its creation
   * or from now. Reports what that would do (for the operator's decision) and, with `apply`,
   * does it in one transaction: only rows still permanent; explicit expiries are untouched.
   * Nothing is deleted here: the server's purge removes whatever has then expired.
   */
  defaultExpiryPlan(days: number, from: 'created' | 'now', apply = false, now = new Date()): ExpiryPlan {
    const nowS = Math.floor(now.getTime() / 1000);
    const span = days * 86400;
    const rows = this.db.prepare(
      `SELECT p.id, p.owner_name, p.created_at, p.size + coalesce((SELECT sum(a.size) FROM attachments a WHERE a.paste_id = p.id), 0) AS bytes
         FROM pastes p WHERE p.expires_at IS NULL`,
    ).all() as Row[];
    const totals = this.db.prepare(
      `SELECT count(*) AS n, coalesce(sum(size), 0) + coalesce((SELECT sum(size) FROM attachments), 0) AS bytes FROM pastes`,
    ).get() as Row;
    const plan: ExpiryPlan = {
      from, days, all: { pastes: Number(totals.n), bytes: Number(totals.bytes) },
      permanent: { pastes: rows.length, bytes: 0 }, expireNow: { pastes: 0, bytes: 0 }, expireNowByOwner: {}, applied: 0,
    };
    const set = this.db.prepare('UPDATE pastes SET expires_at = ? WHERE id = ? AND expires_at IS NULL');
    const tx = this.db.transaction(() => {
      for (const r of rows) {
        const bytes = Number(r.bytes);
        plan.permanent.bytes += bytes;
        const at = from === 'created' ? Number(r.created_at) + span : nowS + span;
        if (at <= nowS) {
          plan.expireNow.pastes++;
          plan.expireNow.bytes += bytes;
          const o = str(r.owner_name) || '(no owner)';
          const e = (plan.expireNowByOwner[o] ??= { pastes: 0, bytes: 0 });
          e.pastes++;
          e.bytes += bytes;
        }
        if (apply) plan.applied += set.run(at, str(r.id)).changes;
      }
    });
    tx();
    return plan;
  }

  async purgeExpired(): Promise<number> {
    const victims = this.db
      .prepare('SELECT id, blob_ref, storage FROM pastes WHERE expires_at IS NOT NULL AND expires_at <= ?')
      .all(nowUnix()) as Row[];
    const del = this.db.prepare('DELETE FROM pastes WHERE id = ?');
    const objects: ObjectRef[] = [];
    try {
      for (const v of victims) {
        const id = str(v.id);
        const onS3 = backend(v.storage) === STORAGE_S3;
        objects.push(...(onS3 ? [{ pasteId: id, key: pasteObjectKey(id, str(v.blob_ref)) }] : []), ...this.attachmentObjects(id));
        del.run(id);
        if (!onS3) this.unlinkBlobRef(id, str(v.blob_ref));
        // The rows cascade; the files would otherwise stay behind.
        this.removeAllAttachments(id);
      }
    } finally {
      await this.dropObjects(objects);
    }
    return victims.length;
  }

  /** Go: UserStats. '' userId returns zeros. */
  userStats(userId: string): UserStats {
    const out: UserStats = { pasteCount: 0, bytesUsed: 0, tokenCount: 0 };
    if (userId === '') return out;
    const a = this.db
      .prepare(
        `SELECT COUNT(*) AS c, COALESCE(SUM(size), 0) AS b
   FROM pastes
  WHERE owner_id = ?
    AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .get(userId, nowUnix()) as Row;
    out.pasteCount = Number(a.c);
    out.bytesUsed = Number(a.b);
    const t = this.db.prepare('SELECT COUNT(*) AS c FROM api_tokens WHERE user_id = ?').get(userId) as Row;
    out.tokenCount = Number(t.c);
    return out;
  }

  // ---------------------------------------------------------------- users

  /**
   * Go: UpsertUser. On conflict refreshes username/email/name/avatar_url
   * only; is_admin, source and deactivated_at are left untouched.
   */
  /**
   * Upsert keyed on the row id, as before paste#17. Sign-in no longer uses it
   * (see signInGitLab); it stays for programmatic provisioning and tests.
   */
  upsertUser(u: UserInput): void {
    if (!u.createdAt) u.createdAt = new Date();
    const source = u.source || USER_SOURCE_GITLAB;
    this.db
      .prepare(
        `INSERT INTO users(id, username, email, name, avatar_url, is_admin, source, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
    username = excluded.username,
    email = excluded.email,
    name = excluded.name,
    avatar_url = excluded.avatar_url`,
      )
      .run(u.id, str(u.username), str(u.email), str(u.name), str(u.avatarUrl), u.isAdmin ? 1 : 0, source, toUnix(u.createdAt));
  }

  /**
   * Sign-in (paste#17, #18). The identity is (issuer, subject): the GitLab
   * instance's host and the user id it reports. A numeric id alone means
   * nothing across instances -- id 34 on gitlab-old.example and id 34 on
   * gitlab.example can be two different people -- so a row is matched
   * ONLY by both. Rows from before (issuer NULL) are never matched; an
   * administrator adopts or relinks them after verifying who they belong to.
   *
   * A first sign-in creates a row whose id is `<issuer>:<subject>`, which no
   * legacy numeric id can equal. If another row holds the username, that row
   * is stale (GitLab usernames are unique at any one moment): its username
   * moves aside to `name~<its id>` and its pastes and tokens stay on it.
   * A deactivated row's sign-in is refused and changes nothing.
   */
  signInGitLab(issuer: string, subject: string, profile: { username: string; email?: string; name?: string; avatarUrl?: string }): SignInResult {
    if (issuer === '' || subject === '') throw new Error('issuer and subject required');
    let result: SignInResult = { userId: '', created: false, movedAside: null };
    const tx = this.db.transaction(() => {
      const found = this.db.prepare('SELECT id, deactivated_at FROM users WHERE issuer = ? AND subject = ?').get(issuer, subject) as Row | undefined;
      if (found && found.deactivated_at != null) throw new DeactivatedUserError(str(found.id));
      const id = found ? str(found.id) : `${issuer}:${subject}`;
      const holder = this.db.prepare('SELECT id, source FROM users WHERE username = ?').get(profile.username) as Row | undefined;
      let movedAside: SignInResult['movedAside'] = null;
      // Only a GitLab row is a possible predecessor. A local user is not made
      // stale by a GitLab account of the same name, and moving it aside would
      // re-point username-based administration (paste-admin --user NAME) at
      // the GitLab row (paste#19). That sign-in is refused, changing nothing.
      if (holder && str(holder.id) !== id && (str(holder.source) === USER_SOURCE_LOCAL || str(holder.id).startsWith(LOCAL_USER_ID_PREFIX))) {
        throw new UsernameReservedError(profile.username);
      }
      if (holder && str(holder.id) !== id) {
        const aside = this.freeUsername(`${profile.username}~${str(holder.id)}`);
        this.db.prepare('UPDATE users SET username = ? WHERE id = ?').run(aside, str(holder.id));
        movedAside = { id: str(holder.id), username: aside };
      }
      if (found) {
        this.db
          .prepare('UPDATE users SET username = ?, email = ?, name = ?, avatar_url = ? WHERE id = ?')
          .run(profile.username, str(profile.email), str(profile.name), str(profile.avatarUrl), id);
      } else {
        this.db
          .prepare(
            `INSERT INTO users(id, username, email, name, avatar_url, is_admin, source, created_at, issuer, subject)
VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
          )
          .run(id, profile.username, str(profile.email), str(profile.name), str(profile.avatarUrl), USER_SOURCE_GITLAB, nowUnix(), issuer, subject);
      }
      result = { userId: id, created: !found, movedAside };
    });
    tx();
    return result;
  }

  /**
   * paste-admin adopt-user: an administrator has verified that a legacy row
   * (issuer NULL) belongs to `subject` on `issuer`, so sign-ins match it from
   * now on. Refuses a local user, a row that already has an identity, and an
   * identity another row already has.
   */
  adoptUser(userId: string, issuer: string, subject: string): void {
    if (userId.startsWith(LOCAL_USER_ID_PREFIX)) throw new Error('a local user has no GitLab identity');
    if (issuer === '' || subject === '') throw new Error('issuer and subject required');
    const tx = this.db.transaction(() => {
      const row = this.db.prepare('SELECT issuer FROM users WHERE id = ?').get(userId) as Row | undefined;
      if (!row) throw new NotFoundError();
      if (row.issuer !== null && row.issuer !== undefined) throw new Error(`user ${userId} already has an identity`);
      const other = this.db.prepare('SELECT id FROM users WHERE issuer = ? AND subject = ?').get(issuer, subject) as Row | undefined;
      if (other) throw new Error(`${issuer} user ${subject} is already user ${str(other.id)}`);
      this.db.prepare('UPDATE users SET issuer = ?, subject = ? WHERE id = ?').run(issuer, subject, userId);
    });
    tx();
  }

  /** `want`, or `want~2`, `want~3`, … : the first username no row holds. */
  private freeUsername(want: string): string {
    const taken = this.db.prepare('SELECT 1 FROM users WHERE username = ?');
    if (!taken.get(want)) return want;
    for (let n = 2; ; n++) if (!taken.get(`${want}~${n}`)) return `${want}~${n}`;
  }

  /**
   * paste-admin relink-user: join an old user row to the identity that now
   * signs in (paste#17). Every paste and API token of `fromId` moves to
   * `toId`; `toId` takes `username`, keeps admin if either row had it, and the
   * `fromId` row is deleted. `toId` must exist -- the person signs in first --
   * so the joined row carries a verified (issuer, subject). One transaction:
   * it all happens or none of it does. Run it only after the person's old and
   * current identities are verified (paste#18).
   *
   * Refuses a local user on either side (local ids are not GitLab identities)
   * and a `fromId` equal to `toId`.
   */
  relinkUser(fromId: string, toId: string, username: string, opts: { dryRun?: boolean } = {}): RelinkResult {
    if (fromId === toId) throw new Error('from and to are the same user');
    if (fromId.startsWith(LOCAL_USER_ID_PREFIX) || toId.startsWith(LOCAL_USER_ID_PREFIX)) {
      throw new Error('relink joins GitLab identities; a local user cannot be relinked');
    }
    if (username.trim() === '') throw new Error('username required');
    const result: RelinkResult = { pastes: 0, tokens: 0, dryRun: !!opts.dryRun };
    const tx = this.db.transaction(() => {
      const from = this.getUser(fromId);
      const to = this.getUser(toId);
      // The destination must carry a verified GitLab identity (issuer and
      // subject), or the next sign-in creates a different row and the moved
      // pastes stay out of reach (paste#20). Checked on the stored fields, not
      // the id's shape: an adopted legacy row keeps its numeric id.
      const ident = this.db.prepare('SELECT issuer, subject FROM users WHERE id = ?').get(toId) as Row;
      if (str(ident.issuer) === '' || str(ident.subject) === '') {
        throw new Error(`user ${toId} has no verified GitLab identity; have the person sign in first, or adopt-user it`);
      }
      result.pastes = Number((this.db.prepare('SELECT COUNT(*) AS c FROM pastes WHERE owner_id = ?').get(fromId) as Row).c);
      result.tokens = Number((this.db.prepare('SELECT COUNT(*) AS c FROM api_tokens WHERE user_id = ?').get(fromId) as Row).c);
      // Free the username for the joined row. Nothing else may hold it.
      const holder = this.db.prepare('SELECT id FROM users WHERE username = ?').get(username) as Row | undefined;
      if (holder && str(holder.id) !== fromId && str(holder.id) !== toId) {
        throw new Error(`username ${JSON.stringify(username)} belongs to a third user ${str(holder.id)}`);
      }
      this.db.prepare('UPDATE users SET username = ? WHERE id = ?').run(`${from.username}~relinking`, fromId);
      this.db
        .prepare('UPDATE users SET username = ?, is_admin = MAX(is_admin, ?) WHERE id = ?')
        .run(username, from.isAdmin ? 1 : 0, to.id);
      this.db.prepare('UPDATE pastes SET owner_id = ?, owner_name = ? WHERE owner_id = ?').run(toId, username, fromId);
      this.db.prepare('UPDATE api_tokens SET user_id = ? WHERE user_id = ?').run(toId, fromId);
      this.db.prepare('DELETE FROM users WHERE id = ?').run(fromId);
      if (opts.dryRun) throw new DryRunRollback();
    });
    try {
      tx();
    } catch (e) {
      if (!(e instanceof DryRunRollback)) throw e;
    }
    return result;
  }

  /** Go: CreateLocalUser. Fails if the row exists. Sets u.source = "local". */
  createLocalUser(u: UserInput): void {
    if (!u.id.startsWith(LOCAL_USER_ID_PREFIX)) {
      throw new Error(`local user id must start with ${JSON.stringify(LOCAL_USER_ID_PREFIX)}`);
    }
    if (!u.username) throw new Error('username required');
    if (!u.createdAt) u.createdAt = new Date();
    u.source = USER_SOURCE_LOCAL;
    this.db
      .prepare(
        `INSERT INTO users(id, username, email, name, avatar_url, is_admin, source, created_at, provisioned_by)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(u.id, u.username, str(u.email), str(u.name), str(u.avatarUrl), u.isAdmin ? 1 : 0, u.source, toUnix(u.createdAt), u.provisionedBy || null);
  }

  getUser(id: string): User {
    const row = this.db.prepare(`SELECT ${USER_COLS} FROM users WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new NotFoundError();
    return scanUser(row);
  }

  /** The account a provider identity signs in to, or null. Reads only; sign-in through GitLab creates accounts. */
  findUserByIdentity(issuer: string, subject: string): User | null {
    const row = this.db.prepare(`SELECT ${USER_COLS} FROM users WHERE issuer = ? AND subject = ?`).get(issuer, subject) as Row | undefined;
    return row ? scanUser(row) : null;
  }

  getUserByUsername(username: string): User {
    const row = this.db.prepare(`SELECT ${USER_COLS} FROM users WHERE username = ?`).get(username) as Row | undefined;
    if (!row) throw new NotFoundError();
    return scanUser(row);
  }

  /** All users, created_at ascending. */
  listUsers(): User[] {
    return (this.db.prepare(`SELECT ${USER_COLS} FROM users ORDER BY created_at ASC`).all() as Row[]).map(scanUser);
  }

  updateUserName(userId: string, name: string): void {
    const res = this.db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, userId);
    if (res.changes === 0) throw new NotFoundError();
  }

  /**
   * An account made by a provisioning token never becomes an admin: its token is held by
   * an automation, and the provisioner that made it can replace that token.
   */
  setUserAdmin(userId: string, isAdmin: boolean): void {
    const res = isAdmin
      ? this.db.prepare('UPDATE users SET is_admin = 1 WHERE id = ? AND provisioned_by IS NULL').run(userId)
      : this.db.prepare('UPDATE users SET is_admin = 0 WHERE id = ?').run(userId);
    if (res.changes > 0) return;
    this.getUser(userId); // NotFoundError for a missing row
    throw new Error('an account created by a provisioning token cannot be an admin');
  }

  /** active=false stamps deactivated_at = now; active=true clears it. */
  setUserActive(userId: string, active: boolean): void {
    const res = active
      ? this.db.prepare('UPDATE users SET deactivated_at = NULL WHERE id = ?').run(userId)
      : this.db.prepare('UPDATE users SET deactivated_at = ? WHERE id = ?').run(nowUnix(), userId);
    if (res.changes === 0) throw new NotFoundError();
  }

  /**
   * Go: EnsureLocalAdmin. Creates local:<username> (lowercased, trimmed)
   * as admin, or re-asserts is_admin on an existing row.
   */
  ensureLocalAdmin(username: string, displayName: string): User {
    username = username.trim().toLowerCase();
    if (username === '') throw new Error('admin username required');
    const id = LOCAL_USER_ID_PREFIX + username;
    try {
      const existing = this.getUser(id);
      if (!existing.isAdmin) {
        this.setUserAdmin(id, true);
        existing.isAdmin = true;
      }
      return existing;
    } catch (e) {
      if (!(e instanceof NotFoundError)) throw e;
    }
    this.createLocalUser({ id, username, name: displayName, isAdmin: true });
    return this.getUser(id);
  }

  /** Go: EnsureTokenForUser — INSERT OR IGNORE; returns whether created. */
  ensureTokenForUser(hash: string, userId: string, name: string, policy: TokenPolicy = parseTokenPolicy()): boolean {
    const res = this.db
      .prepare('INSERT OR IGNORE INTO api_tokens(hash, user_id, name, created_at, expires_at, scopes) VALUES (?, ?, ?, ?, ?, ?)')
      .run(hash, userId, name, nowUnix(), policy.expiresAt === null ? null : toUnix(policy.expiresAt), JSON.stringify(parseTokenScopes(policy.scopes, true)));
    return res.changes > 0;
  }

  userHasAnyToken(userId: string): boolean {
    return this.db.prepare('SELECT 1 FROM api_tokens WHERE user_id = ? LIMIT 1').get(userId) !== undefined;
  }

  // ----------------------------------------------------------- API tokens

  createToken(hash: string, userId: string, name: string, policy: TokenPolicy = parseTokenPolicy()): void {
    const insert = () => this.db
      .prepare('INSERT INTO api_tokens(hash, user_id, name, created_at, expires_at, scopes) VALUES (?, ?, ?, ?, ?, ?)')
      .run(hash, userId, name, nowUnix(), policy.expiresAt === null ? null : toUnix(policy.expiresAt), JSON.stringify(parseTokenScopes(policy.scopes, true)));
    if (!policy.scopes.includes(PROVISION_SCOPE)) return void insert();
    // A provisioning token belongs to an account that can do nothing else. The role is read
    // and the token written in one transaction, so a concurrent grant-admin cannot slip between.
    this.db.transaction(() => {
      if (this.getUser(userId).isAdmin) {
        throw new Error('the provision scope is not given to an admin account; create a separate non-admin account for it');
      }
      insert();
    }).immediate();
  }

  /**
   * Go: LookupToken. Returns the row as read, then best-effort touches
   * last_used -- at most once a minute per token (paste#11), so a busy agent
   * is not one database write per request. The account page shows it to the
   * minute at best.
   */
  lookupToken(hash: string): APIToken {
    const row = this.db
      .prepare('SELECT hash, user_id, name, created_at, last_used, expires_at, scopes FROM api_tokens WHERE hash = ?')
      .get(hash) as Row | undefined;
    if (!row) throw new NotFoundError();
    const t = scanToken(row);
    const now = nowUnix();
    if (t.expiresAt !== null && t.expiresAt.getTime() <= Date.now()) throw new NotFoundError();
    if (row.last_used != null && now - Number(row.last_used) < LAST_USED_RESOLUTION_S) return t;
    try {
      this.db.prepare('UPDATE api_tokens SET last_used = ? WHERE hash = ?').run(now, hash);
    } catch {
      // best-effort
    }
    return t;
  }

  /** Tokens for a user, newest first. */
  listTokens(userId: string): APIToken[] {
    return (
      this.db
        .prepare('SELECT hash, user_id, name, created_at, last_used, expires_at, scopes FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC')
        .all(userId) as Row[]
    ).map(scanToken);
  }

  /**
   * Creates the non-admin local account `username` for the provisioner `by`, or takes the
   * one `by` created earlier, and replaces its tokens named `tokenName` with one new token.
   * The ownership check and both writes are one immediate transaction, so nothing another
   * process does in between can turn the new token into one for somebody else's account,
   * and a repeated call leaves exactly one working token.
   */
  provisionAccount(by: string, username: string, name: string, hash: string, tokenName: string, policy: TokenPolicy): { outcome: 'created' | 'replaced' | 'taken' | 'deactivated' | 'revoked'; userId: string } {
    const userId = LOCAL_USER_ID_PREFIX + username;
    return this.db.transaction(() => {
      // The request was admitted before its body arrived. If the provisioner was deactivated,
      // made an admin or lost its last live provisioning token since, nothing is written.
      const owner = (this.db.prepare(`SELECT ${USER_COLS} FROM users WHERE id = ?`).all(by) as Row[]).map(scanUser)[0];
      const live = (this.db.prepare('SELECT hash, user_id, name, created_at, last_used, expires_at, scopes FROM api_tokens WHERE user_id = ?').all(by) as Row[])
        .map(scanToken).some((t) => t.scopes.includes(PROVISION_SCOPE) && (t.expiresAt === null || t.expiresAt.getTime() > Date.now()));
      if (!owner || owner.deactivatedAt || owner.isAdmin || !live) return { outcome: 'revoked' as const, userId };
      const rows = (this.db.prepare(`SELECT ${USER_COLS} FROM users WHERE username = ? OR id = ?`).all(username, userId) as Row[]).map(scanUser);
      const mine = rows.length === 1 && rows[0]!.id === userId && rows[0]!.username === username && !rows[0]!.isAdmin && rows[0]!.provisionedBy === by;
      if (rows.length > 0 && !mine) return { outcome: 'taken' as const, userId };
      if (rows.length > 0 && rows[0]!.deactivatedAt) return { outcome: 'deactivated' as const, userId };
      if (rows.length === 0) this.createLocalUser({ id: userId, username, name, isAdmin: false, provisionedBy: by });
      this.db.prepare('DELETE FROM api_tokens WHERE user_id = ? AND name = ?').run(userId, tokenName);
      this.createToken(hash, userId, tokenName, policy);
      return { outcome: rows.length === 0 ? ('created' as const) : ('replaced' as const), userId };
    }).immediate();
  }

  deleteToken(hash: string, userId: string): void {
    const res = this.db.prepare('DELETE FROM api_tokens WHERE hash = ? AND user_id = ?').run(hash, userId);
    if (res.changes === 0) throw new NotFoundError();
  }

  /**
   * Deletes the one token of `userId` whose hash starts with `prefix` and returns it. With no
   * match or several it deletes nothing and returns how many matched. One transaction, so a
   * token created meanwhile cannot make the choice ambiguous after it was checked.
   */
  deleteTokenByHashPrefix(userId: string, prefix: string): APIToken | number {
    return this.db.transaction(() => {
      const found = this.listTokens(userId).filter((t) => t.hash.startsWith(prefix));
      if (found.length !== 1) return found.length;
      this.deleteToken(found[0]!.hash, userId);
      return found[0]!;
    }).immediate();
  }

  /** SDK SessionStore adapter. SDK timestamps are milliseconds, not Unix seconds. */
  sessionStore<D>(): SDKSessionStore<D> {
    return {
      create: async (r: SessionRecord<D>) => {
        this.db.prepare('INSERT INTO auth_sessions(id, data, created_at, last_seen_at, revoked_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(r.id, JSON.stringify(r.data), r.createdAt, r.lastSeenAt, r.revokedAt ?? null, r.expiresAt ?? null);
      },
      get: async (id) => {
        const r = this.db.prepare('SELECT * FROM auth_sessions WHERE id = ?').get(id) as Row | undefined;
        return r ? {
          id: str(r.id), data: JSON.parse(str(r.data)) as D,
          createdAt: Number(r.created_at), lastSeenAt: Number(r.last_seen_at),
          ...(r.revoked_at === null ? {} : { revokedAt: Number(r.revoked_at) }),
          ...(r.expires_at === null ? {} : { expiresAt: Number(r.expires_at) }),
        } : null;
      },
      touch: async (id, at) => {
        this.db.prepare('UPDATE auth_sessions SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL').run(at, id);
      },
      revoke: async (id, at) => {
        this.db.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(at, id);
      },
    };
  }

  legacySessionConsumed(hash: string): boolean {
    return this.db.prepare('SELECT 1 FROM auth_legacy_consumed WHERE cookie_hash = ?').get(hash) !== undefined;
  }

  /** Atomic across processes: a copied legacy cookie can be exchanged only once. */
  consumeLegacySession(hash: string): boolean {
    return this.db.prepare('INSERT OR IGNORE INTO auth_legacy_consumed(cookie_hash) VALUES (?)').run(hash).changes === 1;
  }

  // ---------------------------------------------------------- attachments

  private attachmentDir(pasteId: string): string {
    return path.join(this.attachDir, shardPrefix(pasteId), pasteId);
  }

  private attachmentPath(pasteId: string, name: string): string {
    return path.join(this.attachmentDir(pasteId), name);
  }

  /** Go: attachmentPathFor. '' ref = legacy file named after the attachment. */
  attachmentPathFor(pasteId: string, name: string, ref: string): string {
    if (ref === '') return this.attachmentPath(pasteId, name);
    if (!validBlobRef(ref)) {
      throw new Error(`invalid attachment ref ${JSON.stringify(ref)} for ${pasteId}/${name}`);
    }
    return path.join(this.attachmentDir(pasteId), ref);
  }

  /**
   * Validates the name and reads the version being replaced, if any. The
   * staging dir is the paste's attachment dir for the data directory (so
   * the final rename stays on one filesystem) and the shared staging dir
   * for the object store (so no empty per-paste dirs pile up on the PVC).
   */
  private prepareAttachment(
    pasteId: string,
    name: string,
    toObjects: boolean,
    ifAbsent = false,
  ): { dir: string; overwriting: boolean; previous: string; prevStorage: StorageBackend } {
    const verr = validateAttachmentName(name);
    if (verr) throw verr;
    const row = this.db
      .prepare('SELECT blob_ref, storage FROM attachments WHERE paste_id = ? AND name = ?')
      .get(pasteId, name) as Row | undefined;
    if (row && ifAbsent) throw new NameTakenError(name);
    const dir = toObjects ? this.stagingDir : this.attachmentDir(pasteId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    return { dir, overwriting: !!row, previous: row ? str(row.blob_ref) : '', prevStorage: backend(row?.storage) };
  }

  /** ifAbsent: insert only, NameTakenError when another file has the name by now. */
  private upsertAttachmentRow(pasteId: string, name: string, contentType: string, w: TmpWrite, ref: string, storage: StorageBackend, ifAbsent = false): Attachment {
    const createdAt = new Date();
    contentType = effectiveContentType(contentType, name);
    const r = this.db
      .prepare(
        `INSERT INTO attachments(paste_id, name, content_type, size, sha256, created_at, blob_ref, storage)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(paste_id, name) DO ${
          ifAbsent
            ? 'NOTHING'
            : `UPDATE SET
    content_type = excluded.content_type,
    size         = excluded.size,
    sha256       = excluded.sha256,
    created_at   = excluded.created_at,
    blob_ref     = excluded.blob_ref,
    storage      = excluded.storage`
        }`,
      )
      .run(pasteId, name, contentType, w.size, w.digestHex, toUnix(createdAt), ref, storage);
    if (r.changes === 0) throw new NameTakenError(name);
    return { pasteId, name, contentType, size: w.size, sha256: w.digestHex, createdAt, blobRef: ref, storage };
  }

  /**
   * Removes the version a committed overwrite replaced. A file goes now; an
   * object is returned for the caller to drop (async), unless it is the
   * very key just committed.
   */
  private discardPreviousAttachment(
    pasteId: string,
    name: string,
    prep: { overwriting: boolean; previous: string; prevStorage: StorageBackend },
    ref: string,
    storage: StorageBackend,
  ): ObjectRef | null {
    if (!prep.overwriting) return null;
    if (prep.prevStorage === STORAGE_S3) {
      const key = attachmentObjectKey(pasteId, name, prep.previous);
      return storage === STORAGE_S3 && prep.previous === ref ? null : { pasteId, key };
    }
    if (prep.previous !== '' && (prep.previous !== ref || storage !== STORAGE_FS)) {
      try {
        removeQuiet(this.attachmentPathFor(pasteId, name, prep.previous));
      } catch {
        // invalid ref; leave it
      }
    } else if (prep.previous === '') {
      removeQuiet(this.attachmentPath(pasteId, name));
    }
    return null;
  }

  private finishAttachment(
    pasteId: string,
    name: string,
    contentType: string,
    prep: { overwriting: boolean; previous: string; prevStorage: StorageBackend },
    w: TmpWrite,
    ifAbsent = false,
    signal?: AbortSignal,
  ): { attachment: Attachment; previous: ObjectRef | null } {
    const ref = name + '.' + w.digestHex.slice(0, 16);
    let finalPath: string;
    try {
      // Stopped (a cancelled or late conversion): nothing goes in.
      signal?.throwIfAborted();
      finalPath = this.attachmentPathFor(pasteId, name, ref);
      fs.renameSync(w.tmp, finalPath);
    } catch (e) {
      removeQuiet(w.tmp);
      throw e;
    }
    let a: Attachment;
    try {
      a = this.upsertAttachmentRow(pasteId, name, contentType, w, ref, STORAGE_FS, ifAbsent);
    } catch (e) {
      // The file that took the name may be these very bytes (same name, same digest): keep it.
      if (!(e instanceof NameTakenError && this.attachmentRef(pasteId, name) === ref)) removeQuiet(finalPath);
      throw e;
    }
    return { attachment: a, previous: this.discardPreviousAttachment(pasteId, name, prep, ref, STORAGE_FS) };
  }

  /**
   * The object-store version of finishAttachment: upload, and only once the
   * store has acknowledged the bytes, upsert the row.
   */
  private async finishAttachmentObject(
    pasteId: string,
    name: string,
    contentType: string,
    prep: { overwriting: boolean; previous: string; prevStorage: StorageBackend },
    w: TmpWrite,
    ifAbsent = false,
    signal?: AbortSignal,
    ownObject = false,
  ): Promise<Attachment> {
    if (ownObject) return this.finishOwnAttachmentObject(pasteId, name, contentType, prep, w, ifAbsent, signal);
    const ref = name + '.' + w.digestHex.slice(0, 16);
    const key = attachmentObjectKey(pasteId, name, ref);
    signal?.throwIfAborted();
    try {
      await this.upload(key, w);
    } finally {
      removeQuiet(w.tmp);
    }
    // Stopped while the bytes went up: no row, and the object goes again.
    if (signal?.aborted) {
      this.unpin(key);
      await this.dropObjects([{ pasteId, key }]);
      signal.throwIfAborted();
    }
    let a: Attachment;
    try {
      a = this.upsertAttachmentRow(pasteId, name, contentType, w, ref, STORAGE_S3, ifAbsent);
    } catch (e) {
      this.unpin(key);
      // No row points at it: roll the upload back (unless the row that won is the same object).
      if (!(e instanceof NameTakenError && this.attachmentRef(pasteId, name) === ref)) await this.dropObjects([{ pasteId, key }]);
      throw e;
    }
    this.unpin(key);
    const previous = this.discardPreviousAttachment(pasteId, name, prep, ref, STORAGE_S3);
    if (previous) await this.dropObjects([previous]);
    return a;
  }

  /**
   * finishAttachmentObject for a write with an object of its own: the ref
   * (and so the key) carries a random suffix, so no other attempt, worker
   * or upload shares it, and every path that doesn't commit deletes just
   * that key, best-effort and unawaited.
   */
  private async finishOwnAttachmentObject(
    pasteId: string,
    name: string,
    contentType: string,
    prep: { overwriting: boolean; previous: string; prevStorage: StorageBackend },
    w: TmpWrite,
    ifAbsent: boolean,
    signal?: AbortSignal,
  ): Promise<Attachment> {
    const ref = `${name}.${w.digestHex.slice(0, 16)}.${randomBytes(6).toString('hex')}`;
    const key = attachmentObjectKey(pasteId, name, ref);
    try {
      await this.putOwnObject(pasteId, key, w, signal);
    } finally {
      removeQuiet(w.tmp);
    }
    let a: Attachment;
    try {
      // Stopped while the bytes went up: no row.
      signal?.throwIfAborted();
      a = this.upsertAttachmentRow(pasteId, name, contentType, w, ref, STORAGE_S3, ifAbsent);
    } catch (e) {
      this.forgetOwnObject(pasteId, key);
      throw e;
    }
    const previous = this.discardPreviousAttachment(pasteId, name, prep, ref, STORAGE_S3);
    if (previous) void this.dropObjects([previous]);
    return a;
  }

  /**
   * Go: AddAttachment. Writes a new version and upserts the row (same name
   * replaces). Throws the validation Error, etc. Data directory only: with
   * an object store configured, use addAttachmentStream.
   */
  addAttachment(pasteId: string, name: string, contentType: string, data: BlobSource): Attachment {
    if (this.writesToObjects) throw new StorageError('storage: uploads go to the object store; use addAttachmentStream');
    const prep = this.prepareAttachment(pasteId, name, false);
    const w = writeTempSync(prep.dir, data);
    const { attachment, previous } = this.finishAttachment(pasteId, name, contentType, prep, w);
    // Only an object-store row replaced by a file leaves an object behind.
    if (previous) void this.dropObjects([previous]);
    return attachment;
  }

  /**
   * Streaming AddAttachment. Writes to the object store when one is
   * configured, else to the data directory. ifAbsent: never replace a file;
   * NameTakenError when the name is (or, by commit time, has been) taken.
   * signal: stops the write; once it has fired no row commits (it is
   * checked just before the row goes in). ownObject (conversion outputs):
   * on the object store the version gets a key of its own, the signal
   * aborts the upload itself, and a write that does not commit deletes its
   * object without waiting; plain uploads keep their content-addressed key.
   */
  async addAttachmentStream(
    pasteId: string,
    name: string,
    contentType: string,
    src: StreamSource,
    opts: { ifAbsent?: boolean; signal?: AbortSignal; ownObject?: boolean } = {},
  ): Promise<Attachment> {
    const { ifAbsent = false, signal, ownObject = false } = opts;
    signal?.throwIfAborted();
    const prep = this.prepareAttachment(pasteId, name, this.writesToObjects, ifAbsent);
    const w = await writeTempStream(prep.dir, src, undefined, signal);
    // A video attachment is probed on its staged file, before it moves or uploads (paste#9).
    const facts = this.probe && effectiveContentType(contentType, name).startsWith('video/')
      ? await this.probe(w.tmp, signal).catch((err: unknown) => {
          this.log.warn({ paste: pasteId, name, err }, 'media_probe_failed');
          return null;
        })
      : null;
    if (this.writesToObjects) {
      const a = await this.finishAttachmentObject(pasteId, name, contentType, prep, w, ifAbsent, signal, ownObject);
      this.commitMedia(pasteId, name, a.blobRef, facts);
      return a;
    }
    const { attachment, previous } = this.finishAttachment(pasteId, name, contentType, prep, w, ifAbsent, signal);
    this.commitMedia(pasteId, name, attachment.blobRef, facts);
    if (previous) await this.dropObjects([previous]);
    return attachment;
  }

  /**
   * Go: OpenAttachment. Invalid name => NotFoundError. Caller closes file.
   * Data directory only; openAttachmentContent reads either backend.
   */
  openAttachment(pasteId: string, name: string): { file: BlobFile; attachment: Attachment } {
    if (validateAttachmentName(name)) throw new NotFoundError();
    const a = this.getAttachment(pasteId, name);
    if (a.storage !== STORAGE_FS) throw onObjectStore();
    const p = this.attachmentPathFor(pasteId, name, a.blobRef);
    try {
      return { file: BlobFile.open(p), attachment: a };
    } catch (e) {
      if (isEnoent(e)) throw new NotFoundError();
      throw e;
    }
  }

  /**
   * An attachment's row, and an opener for its committed bytes (or a range
   * of them) on whichever backend that row names, so a caller can decide
   * the range from the same row it serves. Invalid name, no row, or missing
   * bytes => NotFoundError.
   */
  openAttachmentContent(
    pasteId: string,
    name: string,
  ): { attachment: Attachment; open: (range?: ByteRange) => Promise<ReadableStream<Uint8Array>> } {
    if (validateAttachmentName(name)) throw new NotFoundError();
    const a = this.getAttachment(pasteId, name);
    const open = async (range?: ByteRange): Promise<ReadableStream<Uint8Array>> => {
      if (a.storage === STORAGE_S3) return this.requireObjects().get(attachmentObjectKey(pasteId, name, a.blobRef), range);
      try {
        return BlobFile.open(this.attachmentPathFor(pasteId, name, a.blobRef)).stream(undefined, range);
      } catch (e) {
        if (isEnoent(e)) throw new NotFoundError();
        throw e;
      }
    };
    return { attachment: a, open };
  }

  /** The committed version's ref of an attachment, or null. */
  private attachmentRef(pasteId: string, name: string): string | null {
    const row = this.db.prepare('SELECT blob_ref FROM attachments WHERE paste_id = ? AND name = ?').get(pasteId, name) as Row | undefined;
    return row ? str(row.blob_ref) : null;
  }

  getAttachment(pasteId: string, name: string): Attachment {
    const row = this.db
      .prepare(`SELECT ${ATTACH_COLS} FROM attachments WHERE paste_id = ? AND name = ?`)
      .get(pasteId, name) as Row | undefined;
    if (!row) throw new NotFoundError();
    return scanAttachment(row);
  }

  /** Oldest first (created_at, then name). */
  listAttachments(pasteId: string): Attachment[] {
    return (
      this.db
        .prepare(`SELECT ${ATTACH_COLS} FROM attachments WHERE paste_id = ? ORDER BY created_at ASC, name ASC`)
        .all(pasteId) as Row[]
    ).map(scanAttachment);
  }

  /**
   * Go: RemoveAttachment — row then bytes (an object best-effort). Invalid
   * name => NotFoundError. The row is gone before the first await.
   */
  async removeAttachment(pasteId: string, name: string, onlyRef?: string): Promise<void> {
    if (validateAttachmentName(name)) throw new NotFoundError();
    const row = this.db
      .prepare('SELECT blob_ref, storage FROM attachments WHERE paste_id = ? AND name = ?')
      .get(pasteId, name) as Row | undefined;
    if (!row) throw new NotFoundError();
    // onlyRef: remove that version only (a cancelled conversion's output), never a file that replaced it.
    if (onlyRef !== undefined && str(row.blob_ref) !== onlyRef) throw new NotFoundError();
    // The version read above, as stored: a row from before content addressing has a NULL ref.
    const res = this.db
      .prepare('DELETE FROM attachments WHERE paste_id = ? AND name = ? AND blob_ref IS ?')
      .run(pasteId, name, row.blob_ref ?? null);
    if (res.changes === 0) throw new NotFoundError();
    if (backend(row.storage) === STORAGE_S3) {
      await this.dropObjects([{ pasteId, key: attachmentObjectKey(pasteId, name, str(row.blob_ref)) }]);
      return;
    }
    const p = this.attachmentPathFor(pasteId, name, str(row.blob_ref));
    try {
      fs.unlinkSync(p);
    } catch (e) {
      if (isEnoent(e)) return;
      throw e;
    }
  }

  private removeAllAttachments(pasteId: string): void {
    fs.rmSync(this.attachmentDir(pasteId), { recursive: true, force: true });
  }

  // ------------------------------------------- migrate-objects (paste#21)

  private migrationRows(storage: StorageBackend, includeText = false): MigrationRow[] {
    const out: MigrationRow[] = [];
    const pastes = this.db
      .prepare(`SELECT id, kind, COALESCE(blob_ref, '') AS ref, size FROM pastes WHERE (? OR kind != ?) AND storage = ? ORDER BY created_at, id`)
      .all(includeText ? 1 : 0, KIND_TEXT, storage) as Row[];
    for (const r of pastes) {
      const id = str(r.id);
      const ref = str(r.ref);
      out.push({
        table: 'pastes', kind: str(r.kind), pasteId: id, name: '', ref, size: Number(r.size), sha256: '',
        localPath: this.blobPathFor(id, ref), key: pasteObjectKey(id, ref),
      });
    }
    const atts = this.db
      .prepare(`SELECT paste_id, name, COALESCE(blob_ref, '') AS ref, size, sha256 FROM attachments WHERE storage = ? ORDER BY paste_id, name`)
      .all(storage) as Row[];
    for (const r of atts) {
      const pid = str(r.paste_id);
      const name = str(r.name);
      const ref = str(r.ref);
      out.push({
        table: 'attachments', pasteId: pid, name, ref, size: Number(r.size), sha256: str(r.sha256),
        localPath: this.attachmentPathFor(pid, name, ref), key: attachmentObjectKey(pid, name, ref),
      });
    }
    return out;
  }

  /** Bounded counts and byte totals for Prometheus /metrics scraping. */
  metricsSnapshot(now = nowUnix()): StoreMetricsSnapshot {
    const itemsByKind = { text: 0, image: 0, video: 0, file: 0 };
    const bytesByStorage = { fs: 0, s3: 0 };
    const conversionsByStatus = { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 };

    const kindRows = this.db
      .prepare('SELECT kind, COUNT(*) AS n FROM pastes WHERE expires_at IS NULL OR expires_at > ? GROUP BY kind')
      .all(now) as Row[];
    for (const r of kindRows) {
      const k = str(r.kind);
      if ((PASTE_KINDS as readonly string[]).includes(k)) {
        itemsByKind[k as keyof typeof itemsByKind] = Number(r.n);
      }
    }

    const pasteBytes = this.db
      .prepare(
        `SELECT storage, COALESCE(SUM(size), 0) AS b
           FROM pastes
          WHERE expires_at IS NULL OR expires_at > ?
          GROUP BY storage`,
      )
      .all(now) as Row[];
    const attBytes = this.db
      .prepare(
        `SELECT a.storage, COALESCE(SUM(a.size), 0) AS b
           FROM attachments a JOIN pastes p ON p.id = a.paste_id
          WHERE p.expires_at IS NULL OR p.expires_at > ?
          GROUP BY a.storage`,
      )
      .all(now) as Row[];
    for (const r of [...pasteBytes, ...attBytes]) {
      const s = str(r.storage);
      if ((STORAGE_BACKENDS as readonly string[]).includes(s)) {
        bytesByStorage[s as keyof typeof bytesByStorage] += Number(r.b);
      }
    }

    const convRows = this.db
      .prepare('SELECT status, COUNT(*) AS n FROM conversions GROUP BY status')
      .all() as Row[];
    for (const r of convRows) {
      const st = str(r.status);
      if ((CONVERSION_STATUSES as readonly string[]).includes(st)) {
        conversionsByStatus[st as keyof typeof conversionsByStatus] = Number(r.n);
      }
    }

    return { itemsByKind, bytesByStorage, conversionsByStatus };
  }

  /** How many pastes and attachments rows have their bytes in the object store. */
  countObjectRows(): number {
    const p = this.db.prepare('SELECT COUNT(*) AS c FROM pastes WHERE storage = ?').get(STORAGE_S3) as Row;
    const a = this.db.prepare('SELECT COUNT(*) AS c FROM attachments WHERE storage = ?').get(STORAGE_S3) as Row;
    return Number(p.c) + Number(a.c);
  }

  /** Rows whose bytes belong in the object store and are still on the data directory. */
  objectMigrationCandidates(includeText = false): MigrationRow[] {
    return this.migrationRows(STORAGE_FS, includeText);
  }

  /** Rows whose bytes are in the object store (a local copy may remain). */
  rowsOnObjectStore(includeText = false): MigrationRow[] {
    return this.migrationRows(STORAGE_S3, includeText);
  }

  /**
   * Flips one migrated row to 's3' -- only if it still commits the exact
   * version that was uploaded and verified, and is still on 'fs'. False
   * when the row changed or went away meanwhile (the object is then an
   * orphan, which is harmless).
   */
  markOnObjectStore(r: MigrationRow): boolean {
    const tx = this.db.transaction((): number => {
      if (r.table === 'pastes') {
        return this.db
          .prepare(`UPDATE pastes SET storage = ? WHERE id = ? AND COALESCE(blob_ref, '') = ? AND storage = ?`)
          .run(STORAGE_S3, r.pasteId, r.ref, STORAGE_FS).changes;
      }
      return this.db
        .prepare(`UPDATE attachments SET storage = ? WHERE paste_id = ? AND name = ? AND COALESCE(blob_ref, '') = ? AND sha256 = ? AND storage = ?`)
        .run(STORAGE_S3, r.pasteId, r.name, r.ref, r.sha256, STORAGE_FS).changes;
    });
    return tx() === 1;
  }

  /** Whether the row still commits this version, on 's3'. */
  isOnObjectStore(r: MigrationRow): boolean {
    const row = r.table === 'pastes'
      ? this.db.prepare(`SELECT 1 FROM pastes WHERE id = ? AND COALESCE(blob_ref, '') = ? AND storage = ?`).get(r.pasteId, r.ref, STORAGE_S3)
      : this.db
        .prepare(`SELECT 1 FROM attachments WHERE paste_id = ? AND name = ? AND COALESCE(blob_ref, '') = ? AND storage = ?`)
        .get(r.pasteId, r.name, r.ref, STORAGE_S3);
    return row !== undefined;
  }
}

/** Escapes SQLite LIKE wildcards for ESCAPE '\'. */
function escapeLike(s: string): string {
  return s.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}
