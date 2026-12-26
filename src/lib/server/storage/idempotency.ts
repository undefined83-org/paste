// Atomic Idempotency-Key persistence (paste#78): two-phase in_progress claim
// in SQLite so retrying POST create/convert/token routes after a timeout or
// network reset never duplicates pastes, attachments, conversions or tokens.
import type Database from 'better-sqlite3';

export const IDEMPOTENCY_TABLE = 'api_idempotency_keys';
/** 24-hour retention in whole Unix seconds (avoids ms-day math). */
export const IDEMPOTENCY_TTL_SECONDS = 86_400;
/** Header value contract from paste#78. */
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{1,128}$/;

export type IdempotencyBeginResult =
  | { kind: 'claimed' }
  | { kind: 'in_progress' }
  | { kind: 'mismatch' }
  | { kind: 'secret_already_minted' }
  | { kind: 'replay'; statusCode: number; responseBody: string; responseHeaders: Record<string, string> };

interface IdempotencyRow {
  request_hash: string;
  state: string;
  status_code: number | null;
  response_body: string | null;
  response_headers: string | null;
}

const nowUnix = (): number => Math.floor(Date.now() / 1000);

/**
 * Additive, idempotent migration for api_idempotency_keys.
 * Checks sqlite_master first so reopens stay pure WAL readers (no write lock).
 */
export function idempotencyUp(db: Database.Database): void {
  const exists = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${IDEMPOTENCY_TABLE}'`)
    .get();
  if (exists) return;
  db.transaction(() => {
    db.exec(`
CREATE TABLE IF NOT EXISTS ${IDEMPOTENCY_TABLE} (
    owner_id         TEXT    NOT NULL,
    route            TEXT    NOT NULL,
    key              TEXT    NOT NULL,
    request_hash     TEXT    NOT NULL,
    state            TEXT    NOT NULL CHECK (state IN ('in_progress', 'completed', 'completed_no_replay')),
    status_code      INTEGER,
    response_body    TEXT,
    response_headers TEXT,
    created_at       INTEGER NOT NULL,
    expires_at       INTEGER NOT NULL,
    PRIMARY KEY (owner_id, route, key)
);
CREATE INDEX IF NOT EXISTS idx_api_idempotency_keys_expires ON ${IDEMPOTENCY_TABLE}(expires_at);
`);
  }).immediate();
}

/** Reversible down migration for tests and rollbacks. */
export function idempotencyDown(db: Database.Database): void {
  db.transaction(() => {
    db.exec(`DROP TABLE IF EXISTS ${IDEMPOTENCY_TABLE}`);
  })();
}

function parseHeaders(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * SQLite-backed atomic two-phase idempotency store.
 * Every state transition uses SQLite transactions/constraints so concurrent
 * requests for the same (owner_id, route, key) never both execute the action.
 */
export class IdempotencyStore {
  constructor(private readonly db: Database.Database) {}

  /**
   * Atomically claim (ownerId, route, key) as `in_progress`, or report why
   * the caller must replay (201/202), wait/conflict (409), or fail (422).
   */
  begin(
    ownerId: string,
    route: string,
    key: string,
    requestHash: string,
    ttlSeconds = IDEMPOTENCY_TTL_SECONDS,
    now = nowUnix(),
  ): IdempotencyBeginResult {
    return this.db
      .transaction((): IdempotencyBeginResult => {
        // Evict an expired entry for this exact key so it can be reused cleanly.
        this.db
          .prepare(`DELETE FROM ${IDEMPOTENCY_TABLE} WHERE owner_id = ? AND route = ? AND key = ? AND expires_at <= ?`)
          .run(ownerId, route, key, now);

        const ins = this.db
          .prepare(
            `INSERT INTO ${IDEMPOTENCY_TABLE}
               (owner_id, route, key, request_hash, state, status_code, response_body, response_headers, created_at, expires_at)
             VALUES (?, ?, ?, ?, 'in_progress', NULL, NULL, NULL, ?, ?)
             ON CONFLICT (owner_id, route, key) DO NOTHING`,
          )
          .run(ownerId, route, key, requestHash, now, now + ttlSeconds);

        if (ins.changes === 1) return { kind: 'claimed' };

        const row = this.db
          .prepare(
            `SELECT request_hash, state, status_code, response_body, response_headers
               FROM ${IDEMPOTENCY_TABLE}
              WHERE owner_id = ? AND route = ? AND key = ?`,
          )
          .get(ownerId, route, key) as IdempotencyRow | undefined;

        if (!row) return { kind: 'in_progress' };
        if (row.request_hash !== requestHash) return { kind: 'mismatch' };
        if (row.state === 'in_progress') return { kind: 'in_progress' };
        if (row.state === 'completed_no_replay') return { kind: 'secret_already_minted' };
        return {
          kind: 'replay',
          statusCode: row.status_code ?? 200,
          responseBody: row.response_body ?? '',
          responseHeaders: parseHeaders(row.response_headers),
        };
      })
      .immediate();
  }

  /** Commit a replayable 2xx response for a claimed key. */
  complete(
    ownerId: string,
    route: string,
    key: string,
    statusCode: number,
    responseBody: string,
    responseHeaders: Record<string, string> = {},
  ): void {
    const hdrJson = Object.keys(responseHeaders).length > 0 ? JSON.stringify(responseHeaders) : null;
    this.db
      .prepare(
        `UPDATE ${IDEMPOTENCY_TABLE}
            SET state = 'completed', status_code = ?, response_body = ?, response_headers = ?
          WHERE owner_id = ? AND route = ? AND key = ? AND state = 'in_progress'`,
      )
      .run(statusCode, responseBody, hdrJson, ownerId, route, key);
  }

  /**
   * Commit a token-minting operation without storing plaintext secret values.
   * Replays for the same key get 409 Conflict instead of re-minting an orphan.
   */
  completeNoReplay(ownerId: string, route: string, key: string, statusCode: number, metadataBody: string): void {
    this.db
      .prepare(
        `UPDATE ${IDEMPOTENCY_TABLE}
            SET state = 'completed_no_replay', status_code = ?, response_body = ?, response_headers = NULL
          WHERE owner_id = ? AND route = ? AND key = ? AND state = 'in_progress'`,
      )
      .run(statusCode, metadataBody, ownerId, route, key);
  }

  /** Release an in-flight claim when the operation fails before committing. */
  release(ownerId: string, route: string, key: string): void {
    this.db
      .prepare(`DELETE FROM ${IDEMPOTENCY_TABLE} WHERE owner_id = ? AND route = ? AND key = ? AND state = 'in_progress'`)
      .run(ownerId, route, key);
  }

  /** Delete expired keys; returns how many were removed. Called by purge timer. */
  prune(now = nowUnix()): number {
    return this.db.prepare(`DELETE FROM ${IDEMPOTENCY_TABLE} WHERE expires_at <= ?`).run(now).changes;
  }

  /** Row count, for tests. */
  get size(): number {
    return this.db.prepare(`SELECT count(*) FROM ${IDEMPOTENCY_TABLE}`).pluck().get() as number;
  }
}
