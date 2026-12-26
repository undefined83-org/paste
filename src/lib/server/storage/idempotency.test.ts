import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  IDEMPOTENCY_TABLE,
  IdempotencyStore,
  idempotencyDown,
  idempotencyUp,
} from './idempotency';

function openMem(): Database.Database {
  const db = new Database(':memory:');
  idempotencyUp(db);
  return db;
}

describe('IdempotencyStore', () => {
  it('migration is additive, idempotent, and reversible', () => {
    const db = openMem();
    // Second up call is a no-op reader.
    idempotencyUp(db);
    const cols = db.prepare(`PRAGMA table_info(${IDEMPOTENCY_TABLE})`).all() as { name: string }[];
    expect(cols.map((c) => c.name)).toEqual([
      'owner_id',
      'route',
      'key',
      'request_hash',
      'state',
      'status_code',
      'response_body',
      'response_headers',
      'created_at',
      'expires_at',
    ]);
    idempotencyDown(db);
    const gone = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(IDEMPOTENCY_TABLE);
    expect(gone).toBeUndefined();
    db.close();
  });

  it('handles claim, in_progress, mismatch, replay, release, secret_already_minted, and prune', () => {
    const db = openMem();
    const s = new IdempotencyStore(db);
    const t0 = 1_700_000_000;

    // 1. First claim succeeds.
    expect(s.begin('u1', 'POST /api/pastes', 'k1', 'hashA', 86_400, t0)).toEqual({ kind: 'claimed' });
    // 2. Concurrent same key + same hash -> in_progress.
    expect(s.begin('u1', 'POST /api/pastes', 'k1', 'hashA', 86_400, t0 + 1)).toEqual({ kind: 'in_progress' });
    // 3. Same key + different hash -> mismatch (422).
    expect(s.begin('u1', 'POST /api/pastes', 'k1', 'hashB', 86_400, t0 + 1)).toEqual({ kind: 'mismatch' });
    // 4. Different owner or route is independent.
    expect(s.begin('u2', 'POST /api/pastes', 'k1', 'hashB', 86_400, t0 + 1)).toEqual({ kind: 'claimed' });
    s.release('u2', 'POST /api/pastes', 'k1');
    expect(s.begin('u2', 'POST /api/pastes', 'k1', 'hashC', 86_400, t0 + 2)).toEqual({ kind: 'claimed' });

    // 5. Commit k1 -> replay returns status, body, and headers.
    s.complete('u1', 'POST /api/pastes', 'k1', 201, '{"id":"abc"}\n', { 'x-paste-redactions': '2' });
    expect(s.begin('u1', 'POST /api/pastes', 'k1', 'hashA', 86_400, t0 + 5)).toEqual({
      kind: 'replay',
      statusCode: 201,
      responseBody: '{"id":"abc"}\n',
      responseHeaders: { 'x-paste-redactions': '2' },
    });
    expect(s.begin('u1', 'POST /api/pastes', 'k1', 'hashOTHER', 86_400, t0 + 5)).toEqual({ kind: 'mismatch' });

    // 6. Token minting commit -> secret_already_minted (409) without secret replay.
    expect(s.begin('u1', 'POST /api/tokens', 'tk1', 'hashT', 86_400, t0)).toEqual({ kind: 'claimed' });
    s.completeNoReplay('u1', 'POST /api/tokens', 'tk1', 201, '{"hash":"h1"}');
    expect(s.begin('u1', 'POST /api/tokens', 'tk1', 'hashT', 86_400, t0 + 5)).toEqual({
      kind: 'secret_already_minted',
    });

    // 7. After 24h TTL expires, prune deletes expired keys and key can be claimed anew.
    expect(s.prune(t0 + 86_399)).toBe(0);
    expect(s.prune(t0 + 86_400)).toBe(2);
    expect(s.begin('u1', 'POST /api/pastes', 'k1', 'hashNEW', 86_400, t0 + 86_401)).toEqual({ kind: 'claimed' });
    db.close();
  });
});
