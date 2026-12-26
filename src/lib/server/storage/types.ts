// Record types, constants, errors and pure helpers of the storage package
// (Go: internal/storage/storage.go + attachments.go type declarations).
import type { TokenScope } from '../auth/token-policy';
import type { StorageBackend } from './objects';

export type PasteKind = 'text' | 'image' | 'video' | 'file';
export const KIND_TEXT: PasteKind = 'text';
export const KIND_IMAGE: PasteKind = 'image';
export const KIND_VIDEO: PasteKind = 'video';
export const KIND_FILE: PasteKind = 'file';

/**
 * Who can reach a paste: public (listed), unlisted (short link only),
 * private (owner only). Empty/unknown normalises to unlisted.
 */
export type Visibility = 'public' | 'unlisted' | 'private';
export const VISIBILITY_PUBLIC: Visibility = 'public';
export const VISIBILITY_UNLISTED: Visibility = 'unlisted';
export const VISIBILITY_PRIVATE: Visibility = 'private';

/** Go: NormalizeVisibility. */
export function normalizeVisibility(v: string | null | undefined): Visibility {
  switch (v) {
    case 'public':
    case 'unlisted':
    case 'private':
      return v;
    default:
      return 'unlisted';
  }
}

export interface Paste {
  /** Explicit opt-in, retained while site-wide rendering is disabled. */
  live?: boolean;
  id: string;
  kind: PasteKind;
  filename: string;
  contentType: string;
  size: number;
  /** Optional syntax-highlight hint for text pastes. */
  language: string;
  visibility: Visibility;
  /** GitLab user id / local:<name>; '' when no auth. */
  ownerId: string;
  ownerName: string;
  createdAt: Date;
  /** null until the paste is first edited. */
  updatedAt: Date | null;
  /** null = permanent. */
  expiresAt: Date | null;
  /**
   * File under the blob shard holding THIS version's bytes. '' is the
   * legacy identity (blob at the paste's own id).
   */
  blobRef: string;
  /**
   * Password protection (paste#13): the encoded scrypt hash
   * ("scrypt$N$r$p$salt$key", see $lib/server/password), '' = none. Never
   * leaves the server: every wire shape and page payload copies fields
   * explicitly and only ever exposes `protected`.
   */
  passwordHash: string;
  /** True when the current password was generated (a passphrase), so the owner can reset it. */
  passwordGenerated: boolean;
  /** Where this version's bytes live (paste#21): 'fs' = the data directory,
   * 's3' = the object store. Always set on rows read back; undefined on a
   * caller-built value means 'fs'.
   */
  storage?: StorageBackend;
  /** Optional view limit (1..100); null or undefined = unlimited (paste#40). */
  maxViews?: number | null;
  /** Views consumed so far for burn-after-reading / view-limit pastes (paste#40). */
  viewsUsed?: number;
  /** True when the body is a browser-side AES-256-GCM ciphertext envelope (paste#40). */
  encrypted?: boolean;
}

/** Atomic view consumption result from Store.consumeView (paste#40). */
export interface ConsumeViewResult {
  allowed: boolean;
  burned: boolean;
  remaining: number | null;
}

/** Remaining views for a view-limited paste, or null when unlimited. */
export function viewsRemaining(p: Pick<Paste, 'maxViews' | 'viewsUsed'>): number | null {
  if (p.maxViews == null) return null;
  return Math.max(0, p.maxViews - (p.viewsUsed ?? 0));
}

/**
 * What callers pass to createPaste/updatePaste. Mirrors Go's zero values:
 * omitted strings are '', omitted size 0, omitted createdAt = now.
 */
export type PasteInput = Partial<Paste> & { id: string };

export interface User {
  /** GitLab id for OAuth users, "local:<slug>" for local users. */
  id: string;
  username: string;
  email: string;
  name: string;
  avatarUrl: string;
  isAdmin: boolean;
  /** "gitlab" | "local". */
  source: string;
  createdAt: Date;
  /** null = active; set = moved-to-inactive (reversible). */
  deactivatedAt: Date | null;
  /** Id of the account whose provision token created this one; '' for every other account. */
  provisionedBy: string;
}

export type UserInput = Partial<User> & { id: string };

/** Go: (*User).Active — a null/undefined user is inactive. */
export function isActive(u: User | null | undefined): boolean {
  return !!u && u.deactivatedAt == null;
}

export const USER_SOURCE_GITLAB = 'gitlab';
export const USER_SOURCE_LOCAL = 'local';
export const LOCAL_USER_ID_PREFIX = 'local:';

export interface APIToken {
  expiresAt: Date | null;
  scopes: TokenScope[];
  /** Raw token, only known at creation time ('' when read from the DB). */
  token: string;
  /** sha256 hex of token, stored in DB. */
  hash: string;
  userId: string;
  name: string;
  createdAt: Date;
  lastUsed: Date | null;
}

export interface Attachment {
  pasteId: string;
  name: string;
  contentType: string;
  size: number;
  sha256: string;
  createdAt: Date;
  /** '' = legacy identity (file named after the attachment itself). */
  blobRef: string;
  /** Where the bytes live: the data directory or the object store (paste#21). */
  storage: StorageBackend;
}

/** Where a conversion job stands (paste#9; 'cancelled' since paste#37). */
export type ConversionStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

/** What a finished job measured on its output (paste#37). */
export interface ConversionOutMeta {
  width?: number;
  height?: number;
  durationSec?: number;
}

/**
 * A conversion job: one version of a file -- the paste's own bytes (name '') or an attachment --
 * converted to one target format (paste#37; paste#9's H.264 copies are target 'h264'). The
 * result is added as a separate attachment, `outName`, next to the original. The engine fields
 * are optional on write (defaults: an H.264 job of the paste's owner) and always set on read.
 */
export interface Conversion {
  /** The job's id; generated when a new row is written without one. */
  id?: string;
  pasteId: string;
  /** '' = the paste's own file, else the attachment's name. */
  name: string;
  /** The source version converted; a new upload of the same name is a new conversion. */
  blobRef: string;
  /** Target format id from the registry; 'h264' = paste#9's copy. */
  target?: string;
  /** The encoder options the job runs with (from the registry pair). */
  options?: Record<string, unknown>;
  /** Registry source format id, e.g. 'png', 'audio', 'video'. */
  sourceFormat?: string;
  /** Who asked: counts against their queue cap. Defaults to the paste's owner. */
  ownerId?: string;
  status: ConversionStatus;
  /** 0-100. */
  progress: number;
  outName: string;
  outSize?: number | null;
  outMeta?: ConversionOutMeta | null;
  /** Why it failed, for the owner. */
  error?: string;
  createdAt: Date;
  updatedAt: Date;
  /** Unix ms: queue order. */
  queuedAt?: number;
  startedAt?: number | null;
  endedAt?: number | null;
  /** The worker running it, and until when (unix ms) its claim holds without a heartbeat. */
  leaseOwner?: string | null;
  leaseUntil?: number | null;
}

/** A conversion as read back: every engine field set. */
export type ConversionJob = Conversion & Required<Pick<Conversion, 'id' | 'target' | 'options' | 'sourceFormat' | 'ownerId' | 'queuedAt'>> & {
  outSize: number | null;
  outMeta: ConversionOutMeta | null;
  startedAt: number | null;
  endedAt: number | null;
  leaseOwner: string | null;
  leaseUntil: number | null;
};

/** A queue row with what the paste lets a viewer see (paste#37's GET /api/convert/queue). */
export interface QueueEntry {
  job: ConversionJob;
  pasteOwnerId: string;
  ownerName: string;
  visibility: string;
  hasPassword: boolean;
  /** The source's file name: the attachment's, or the paste's filename for name ''. */
  fileName: string;
}

/** Result of staging a blob: where it went and how big it is. */
export interface BlobWrite {
  ref: string;
  size: number;
  /** The backend the row must commit (paste#21). */
  storage: StorageBackend;
}

export interface ListOpts {
  /** '' / undefined = all owners. */
  ownerId?: string;
  /** '' / undefined = no visibility filter. */
  visibility?: Visibility | '';
  /** '' / undefined = no kind filter. */
  kind?: PasteKind | '';
  /** '' / undefined = no metadata filter (owner-scoped filename/ID only). */
  query?: string;
  /** Keyset pagination: rows strictly older than (createdAt unix s, id). */
  before?: { createdAt: number; id: string };
  limit?: number;
  offset?: number;
}

export interface UserStats {
  pasteCount: number;
  bytesUsed: number;
  tokenCount: number;
}

export const MAX_ATTACHMENT_NAME_LEN = 128;

// ---- errors (Go sentinels). Check with instanceof. ----

export class StorageError extends Error {}

export class NotFoundError extends StorageError {
  constructor() {
    super('storage: not found');
    this.name = 'NotFoundError';
  }
}

/**
 * Go's GetPaste returns (p, ErrExpired): the row is still returned. The
 * paste is carried on the error so callers that use it on expiry can.
 */
export class ExpiredError extends StorageError {
  constructor(public readonly paste: Paste) {
    super('storage: paste expired');
    this.name = 'ExpiredError';
  }
}

export class ConflictError extends StorageError {
  constructor() {
    super('storage: id already taken');
    this.name = 'ConflictError';
  }
}

/** An attachment name another file took first (addAttachmentStream with ifAbsent). */
export class NameTakenError extends StorageError {
  constructor(readonly attachmentName: string) {
    super(`storage: ${attachmentName} is taken`);
    this.name = 'NameTakenError';
  }
}

// Go-flavoured aliases (same classes).
export const ErrNotFound = NotFoundError;
export const ErrExpired = ExpiredError;
export const ErrConflict = ConflictError;

// ---- pure helpers ----

/**
 * Go: (*Paste).CanAccess. Public/unlisted: anyone. Private: owner only;
 * '' viewer never matches; an owner-less private paste is inaccessible.
 */
export function canAccess(p: Paste | null | undefined, viewerId: string): boolean {
  if (!p) return false;
  switch (normalizeVisibility(p.visibility)) {
    case 'public':
    case 'unlisted':
      return true;
    case 'private':
      return p.ownerId !== '' && p.ownerId === viewerId;
    default:
      return false;
  }
}

/** Go's filepath.Ext: suffix from the final '.' in the final path element. */
export function goExt(path: string): string {
  for (let i = path.length - 1; i >= 0 && path[i] !== '/'; i--) {
    if (path[i] === '.') return path.slice(i);
  }
  return '';
}

/** Go: (*Paste).IsMarkdown. */
export function isMarkdown(p: Paste | null | undefined): boolean {
  if (!p || p.kind !== 'text' || p.encrypted) return false;
  switch ((p.language ?? '').toLowerCase()) {
    case 'md':
    case 'markdown':
    case 'gfm':
      return true;
  }
  if (p.filename) {
    switch (goExt(p.filename).toLowerCase()) {
      case '.md':
      case '.markdown':
      case '.mdown':
      case '.mkd':
        return true;
    }
  }
  switch (p.contentType) {
    case 'text/markdown':
    case 'text/markdown; charset=utf-8':
      return true;
  }
  return false;
}

const validAttachmentNameRe = /^[a-z0-9][a-z0-9._-]*$/;

/** Go: ValidateAttachmentName. Returns null when valid. */
export function validateAttachmentName(name: string): Error | null {
  if (name === '') return new Error('attachment name is empty');
  if (Buffer.byteLength(name, 'utf8') > MAX_ATTACHMENT_NAME_LEN) {
    return new Error(`attachment name longer than ${MAX_ATTACHMENT_NAME_LEN} chars`);
  }
  if (!validAttachmentNameRe.test(name)) return new Error('attachment name must match [a-z0-9][a-z0-9._-]*');
  if (name.includes('..')) return new Error("attachment name must not contain '..'");
  return null;
}
