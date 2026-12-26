// Object storage for paste bodies and attachments. All new bodies live in
// an S3-compatible bucket when OBJECT_STORE=s3, including text.
// Every row records where its bytes are (`storage`: 'fs' | 's3'), so a store
// can hold both while rows are migrated (paste-admin migrate-objects).
//
// Keys mirror the per-row content addressing of the filesystem layout:
//
//   pastes/<paste id>/<blob_ref>            ('' ref: pastes/<id>/<id>)
//   attachments/<paste id>/<blob_ref>       ('' ref: attachments/<id>/<name>)
//
// No shard prefix: a bucket needs none.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { NotFoundError } from './types';

export type StorageBackend = 'fs' | 's3';
export const STORAGE_FS: StorageBackend = 'fs';
export const STORAGE_S3: StorageBackend = 's3';

/** An inclusive byte range, as in `Range: bytes=start-end`. */
export interface ByteRange {
  start: number;
  end: number;
}

/**
 * The operations the product needs from a bucket. Implementations throw
 * NotFoundError for a missing key on get, and return null from head.
 */
export interface ObjectStore {
  /** For logs: endpoint and bucket, never credentials. */
  readonly describe: string;
  /**
   * Uploads the file at `srcPath` (exactly `size` bytes). Resolves only once
   * the store has acknowledged the write; `md5` (base64) lets the store
   * reject bytes that were damaged in transit. `signal` stops the upload
   * (the request is aborted, not just abandoned).
   */
  put(key: string, srcPath: string, size: number, md5: string, signal?: AbortSignal): Promise<void>;
  /** Read-only inventory for an explicit orphan audit; needs ListBucket. */
  listKeys?(prefix: string): AsyncIterable<string>;
  head(key: string): Promise<{ size: number } | null>;
  /** The object's bytes, or the given range of them, as a stream. */
  get(key: string, range?: ByteRange): Promise<ReadableStream<Uint8Array>>;
  /** Idempotent: deleting a missing key succeeds. */
  delete(key: string): Promise<void>;
  /**
   * Every version of exactly this key in a versioned bucket, newest first,
   * delete markers included (paste#6). Used only to restore a backup.
   */
  versions?(key: string): Promise<ObjectVersion[]>;
  /** Makes a noncurrent version of the key its current version again, by copying it. */
  restoreVersion?(key: string, versionId: string): Promise<void>;
}

/** One version of a key in a versioned bucket. */
export interface ObjectVersion {
  versionId: string;
  /** 0 for a delete marker. */
  size: number;
  deleteMarker: boolean;
  lastModified: Date;
}

/** Go-style validBlobRef, duplicated so key building has no store import. */
function validSegment(s: string): boolean {
  if (s === '' || s === '.' || s === '..' || /[/\\]/.test(s)) return false;
  return /^[a-zA-Z0-9._-]+$/.test(s);
}

/** Object key of a paste's bytes. '' ref = the legacy identity (the id). */
export function pasteObjectKey(id: string, ref: string): string {
  const leaf = ref === '' ? id : ref;
  if (!validSegment(id) || !validSegment(leaf)) throw new Error(`invalid object key for paste ${JSON.stringify(id)}`);
  return `pastes/${id}/${leaf}`;
}

/** Object key of an attachment's bytes. '' ref = the legacy identity (the name). */
export function attachmentObjectKey(pasteId: string, name: string, ref: string): string {
  const leaf = ref === '' ? name : ref;
  if (!validSegment(pasteId) || !validSegment(leaf)) {
    throw new Error(`invalid object key for attachment ${JSON.stringify(pasteId + '/' + name)}`);
  }
  return `attachments/${pasteId}/${leaf}`;
}

/** Reads a whole web stream into memory. For tests and small checks only. */
export async function readAllStream(s: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const reader = s.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks);
}

function bufferStream(b: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      if (b.length > 0) c.enqueue(new Uint8Array(b.buffer, b.byteOffset, b.length));
      c.close();
    },
  });
}

/**
 * In-process ObjectStore for tests and local experiments. Behaves like a
 * bucket for the operations above; `failPut` / `failDelete` / `failGet`
 * inject faults, and `objects` is open for tests to inspect or corrupt.
 */
export class MemoryObjectStore implements ObjectStore {
  readonly describe = 'memory';
  readonly objects = new Map<string, Buffer>();
  failPut: ((key: string) => Error | null) | null = null;
  failDelete: ((key: string) => Error | null) | null = null;
  failGet: ((key: string) => Error | null) | null = null;
  /** Every call, in order, e.g. "put pastes/x/x.ab". */
  readonly calls: string[] = [];
  /**
   * Versioning, as an S3 bucket with versioning enabled keeps it: every put
   * and delete adds a version (a delete adds a marker, data null), oldest
   * first. Tests may drop entries to model expired noncurrent versions.
   */
  readonly history = new Map<string, { versionId: string; data: Buffer | null; at: number }[]>();
  private nextVersion = 1;

  private addVersion(key: string, data: Buffer | null): void {
    const h = this.history.get(key) ?? [];
    h.push({ versionId: `v${this.nextVersion++}`, data, at: this.nextVersion });
    this.history.set(key, h);
  }

  async put(key: string, srcPath: string, size: number, md5: string, signal?: AbortSignal): Promise<void> {
    this.calls.push(`put ${key}`);
    await Promise.resolve();
    signal?.throwIfAborted();
    const err = this.failPut?.(key);
    if (err) throw err;
    const data = fs.readFileSync(srcPath);
    if (data.length !== size) throw new Error(`memory store: ${key}: ${data.length} bytes, declared ${size}`);
    if (createHash('md5').update(data).digest('base64') !== md5) throw new Error(`memory store: ${key}: BadDigest`);
    this.objects.set(key, data);
    this.addVersion(key, data);
  }

  async *listKeys(prefix: string): AsyncIterable<string> {
    this.calls.push(`list ${prefix}`);
    for (const key of [...this.objects.keys()].sort()) {
      if (key.startsWith(prefix)) yield key;
    }
  }

  async head(key: string): Promise<{ size: number } | null> {
    this.calls.push(`head ${key}`);
    const b = this.objects.get(key);
    return b ? { size: b.length } : null;
  }

  async get(key: string, range?: ByteRange): Promise<ReadableStream<Uint8Array>> {
    this.calls.push(`get ${key}`);
    const err = this.failGet?.(key);
    if (err) throw err;
    const b = this.objects.get(key);
    if (!b) throw new NotFoundError();
    return bufferStream(range ? b.subarray(range.start, range.end + 1) : b);
  }

  async delete(key: string): Promise<void> {
    this.calls.push(`delete ${key}`);
    await Promise.resolve();
    const err = this.failDelete?.(key);
    if (err) throw err;
    if (this.objects.delete(key)) this.addVersion(key, null);
  }

  async versions(key: string): Promise<ObjectVersion[]> {
    this.calls.push(`versions ${key}`);
    return (this.history.get(key) ?? [])
      .map((v) => ({ versionId: v.versionId, size: v.data?.length ?? 0, deleteMarker: v.data === null, lastModified: new Date(v.at) }))
      .reverse();
  }

  async restoreVersion(key: string, versionId: string): Promise<void> {
    this.calls.push(`restore ${key} ${versionId}`);
    const v = (this.history.get(key) ?? []).find((x) => x.versionId === versionId);
    if (!v || v.data === null) throw new NotFoundError();
    this.objects.set(key, v.data);
    this.addVersion(key, v.data);
  }
}
