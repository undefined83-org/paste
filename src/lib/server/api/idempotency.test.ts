// Integration tests for atomic Idempotency-Key support across all 6 POST routes (paste#78).
import Database from 'better-sqlite3';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ALICE_U1, call, ident, json, jsonInit, multipartBody, newTestApp } from '../../../../test/helpers';
import { app } from '#lib/server/app.ts';
import { DB_FILENAME, MemoryObjectStore } from '#lib/server/storage/index.ts';
import type { PasteResp } from './api';
import type { AttachmentResp } from './attachments';
import type { MintTokenResp } from './admin';

const BOB_U2 = ident('u2', 'bob');
const ADMIN_ID = { ...ident('u-admin', 'admin'), isAdmin: true };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('Idempotency-Key across 6 POST create/convert/token routes (paste#78)', () => {
  it('rejects invalid Idempotency-Key headers with 400', async () => {
    const { store } = newTestApp();
    store.upsertUser({ id: 'u1', username: 'alice', name: 'Alice' });
    const seed = await call('POST', '/api/pastes', jsonInit({ content: 'seed' }, ALICE_U1));
    const { id } = await json<PasteResp>(seed);

    for (const bad of ['', 'has space', 'bad/slash', 'a'.repeat(129)]) {
      const h = { 'Idempotency-Key': bad };
      const r1 = await call('POST', '/api/pastes', {
        ...jsonInit({ content: 'x' }, ALICE_U1),
        headers: { 'Content-Type': 'application/json', ...h },
      });
      expect(r1.status, `pastes bad=${bad}`).toBe(400);

      const r2 = await call('POST', '/api/uploads', { headers: h, identity: ALICE_U1 });
      expect(r2.status, `uploads bad=${bad}`).toBe(400);

      const r3 = await call('POST', `/api/pastes/${id}/files`, { headers: h, identity: ALICE_U1 });
      expect(r3.status, `files bad=${bad}`).toBe(400);

      const r4 = await call('POST', `/api/pastes/${id}/convert`, {
        ...jsonInit({ name: '' }, ALICE_U1),
        headers: { 'Content-Type': 'application/json', ...h },
      });
      expect(r4.status, `convert bad=${bad}`).toBe(400);

      const r5 = await call('POST', '/api/tokens', {
        ...jsonInit({ name: 't' }, ALICE_U1),
        headers: { 'Content-Type': 'application/json', ...h },
      });
      expect(r5.status, `tokens bad=${bad}`).toBe(400);

      const r6 = await call('POST', '/api/admin/users/u1/tokens', {
        ...jsonInit({ name: 't' }, ADMIN_ID),
        headers: { 'Content-Type': 'application/json', ...h },
      });
      expect(r6.status, `admin tokens bad=${bad}`).toBe(400);
    }
  });

  it('POST /api/pastes (JSON + raw text + multipart): replays 1 paste, 422 on mismatch, 409 while in flight, releases on failure', async () => {
    const objects = new MemoryObjectStore();
    const putEntered = deferred();
    const putRelease = deferred();
    let holdNextPut = false;
    let putCount = 0;

    const origPut = objects.put.bind(objects);
    vi.spyOn(objects, 'put').mockImplementation(async (...args) => {
      putCount++;
      if (holdNextPut) {
        holdNextPut = false;
        putEntered.resolve();
        await putRelease.promise;
      }
      return origPut(...args);
    });

    const { store } = newTestApp({}, { objects, writeToObjects: true });

    // 1. JSON sequential retry creates 1 paste and 1 S3 object and replays exact id.
    const jsonReq = () =>
      call('POST', '/api/pastes', {
        body: JSON.stringify({ content: 'hello idempotent', language: 'txt', expires_in: '1h' }),
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'json-key-1' },
        identity: ALICE_U1,
      });
    const r1 = await jsonReq();
    expect(r1.status).toBe(201);
    const p1 = await json<PasteResp>(r1);
    const putsAfterFirst = putCount;

    const r2 = await jsonReq();
    expect(r2.status).toBe(201);
    const p2 = await json<PasteResp>(r2);
    expect(p2.id).toBe(p1.id);
    expect(putCount).toBe(putsAfterFirst);
    expect(store.listPastes({ ownerId: 'u1', limit: 20, offset: 0 }).length).toBe(1);

    // 2. Mismatched body with same key -> 422.
    const mismatch = await call('POST', '/api/pastes', {
      body: JSON.stringify({ content: 'different content', language: 'txt', expires_in: '1h' }),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'json-key-1' },
      identity: ALICE_U1,
    });
    expect(mismatch.status).toBe(422);

    // 3. Different caller can reuse the same key independently.
    const bob = await call('POST', '/api/pastes', {
      body: JSON.stringify({ content: 'bob paste' }),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'json-key-1' },
      identity: BOB_U2,
    });
    expect(bob.status).toBe(201);
    expect((await json<PasteResp>(bob)).id).not.toBe(p1.id);

    // 4. Concurrent duplicate while first S3 put is in flight -> 409 Conflict.
    holdNextPut = true;
    const inflight = call('POST', '/api/pastes', {
      body: JSON.stringify({ content: 'concurrent body' }),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'concurrent-1' },
      identity: ALICE_U1,
    });
    await putEntered.promise;
    const dup = await call('POST', '/api/pastes', {
      body: JSON.stringify({ content: 'concurrent body' }),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'concurrent-1' },
      identity: ALICE_U1,
    });
    expect(dup.status).toBe(409);
    putRelease.resolve();
    const firstDone = await inflight;
    expect(firstDone.status).toBe(201);

    // 5. Raw text retry replays exact id.
    const raw1 = await call('POST', '/api/pastes?filename=notes.txt', {
      body: 'raw hello',
      headers: { 'Content-Type': 'text/plain', 'Idempotency-Key': 'raw-key-1' },
      identity: ALICE_U1,
    });
    const raw2 = await call('POST', '/api/pastes?filename=notes.txt', {
      body: 'raw hello',
      headers: { 'Content-Type': 'text/plain', 'Idempotency-Key': 'raw-key-1' },
      identity: ALICE_U1,
    });
    expect(raw1.status).toBe(201);
    expect(raw2.status).toBe(201);
    expect((await json<PasteResp>(raw2)).id).toBe((await json<PasteResp>(raw1)).id);

    // 6. Multipart file retry replays exact id and rejects mismatched file bytes with 422.
    const makeMp = (bytes: string) =>
      multipartBody([{ name: 'file', filename: 'report.txt', data: new TextEncoder().encode(bytes) }]);
    const mpA1 = makeMp('multipart-bytes-A');
    const m1 = await call('POST', '/api/pastes', {
      body: mpA1.body,
      headers: { 'Content-Type': mpA1.contentType, 'Idempotency-Key': 'mp-key-1' },
      identity: ALICE_U1,
    });
    const mpA2 = makeMp('multipart-bytes-A');
    const m2 = await call('POST', '/api/pastes', {
      body: mpA2.body,
      headers: { 'Content-Type': mpA2.contentType, 'Idempotency-Key': 'mp-key-1' },
      identity: ALICE_U1,
    });
    expect(m1.status).toBe(201);
    expect(m2.status).toBe(201);
    expect((await json<PasteResp>(m2)).id).toBe((await json<PasteResp>(m1)).id);

    const mpB = makeMp('multipart-bytes-B');
    const m3 = await call('POST', '/api/pastes', {
      body: mpB.body,
      headers: { 'Content-Type': mpB.contentType, 'Idempotency-Key': 'mp-key-1' },
      identity: ALICE_U1,
    });
    expect(m3.status).toBe(422);

    // 7. Pre-commit validation error (400) releases in_progress claim so retry succeeds.
    const bad = await call('POST', '/api/pastes', {
      body: JSON.stringify({ content: 'ok', expires_in: 'bogus' }),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'retry-after-fail' },
      identity: ALICE_U1,
    });
    expect(bad.status).toBe(400);
    const fixed = await call('POST', '/api/pastes', {
      body: JSON.stringify({ content: 'ok', expires_in: '1h' }),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'retry-after-fail' },
      identity: ALICE_U1,
    });
    expect(fixed.status).toBe(201);
  });

  it('paste#76 interaction: replayed createPaste returns redacted result and X-Paste-Redactions header', async () => {
    newTestApp({ secretRedactionEnabled: true });
    const fakeSecret = 'glpat-' + 'A'.repeat(20);
    const send = () =>
      call('POST', '/api/pastes', {
        body: JSON.stringify({ content: `token=${fakeSecret}`, filename: 'env.txt' }),
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'redact-key-1' },
        identity: ALICE_U1,
      });

    const r1 = await send();
    expect(r1.status).toBe(201);
    expect(r1.headers.get('x-paste-redactions')).toBe('1');
    const p1 = await json<PasteResp>(r1);
    expect(p1.redactions_count).toBe(1);

    const r2 = await send();
    expect(r2.status).toBe(201);
    expect(r2.headers.get('x-paste-redactions')).toBe('1');
    const p2 = await json<PasteResp>(r2);
    expect(p2).toEqual(p1);

    const raw = await call('GET', `/${p1.id}/raw`, { identity: ALICE_U1 });
    const text = await raw.text();
    expect(text).toContain('[redacted]');
    expect(text).not.toContain(fakeSecret);
  });

  it('POST /api/pastes/{id}/files: replays 1 attachment, 422 on mismatch, preserves X-Paste-Redactions', async () => {
    const { store } = newTestApp({ secretRedactionEnabled: true });
    const seed = await call('POST', '/api/pastes', jsonInit({ content: 'parent' }, ALICE_U1));
    const { id } = await json<PasteResp>(seed);
    const fakeSecret = 'glpat-' + 'B'.repeat(20);

    const attach = (content: string, key: string) => {
      const mp = multipartBody([{ name: 'file', filename: 'notes.txt', data: new TextEncoder().encode(content) }]);
      return call('POST', `/api/pastes/${id}/files`, {
        body: mp.body,
        headers: { 'Content-Type': mp.contentType, 'Idempotency-Key': key },
        identity: ALICE_U1,
      });
    };

    const a1 = await attach(`leak=${fakeSecret}`, 'att-key-1');
    expect(a1.status).toBe(201);
    expect(a1.headers.get('x-paste-redactions')).toBe('1');
    const body1 = await json<AttachmentResp>(a1);
    expect(body1.redactions_count).toBe(1);

    const a2 = await attach(`leak=${fakeSecret}`, 'att-key-1');
    expect(a2.status).toBe(201);
    expect(a2.headers.get('x-paste-redactions')).toBe('1');
    expect(await json<AttachmentResp>(a2)).toEqual(body1);
    expect(store.listAttachments(id).length).toBe(1);

    const a3 = await attach('other content', 'att-key-1');
    expect(a3.status).toBe(422);
  });

  it('POST /api/pastes/{id}/convert: queues 1 job on retry, 422 on different target, 409 while in flight', async () => {
    newTestApp();
    const seed = await call('POST', '/api/pastes', jsonInit({ content: 'hello' }, ALICE_U1));
    const { id } = await json<PasteResp>(seed);

    const submitEntered = deferred();
    const submitRelease = deferred();
    let holdSubmit = false;
    let calls = 0;

    const spy = vi.spyOn(app().converter, 'submit').mockImplementation(async (req) => {
      calls++;
      if (holdSubmit) {
        holdSubmit = false;
        submitEntered.resolve();
        await submitRelease.promise;
      }
      return {
        id: `job-${calls}`,
        pasteId: req.pasteId,
        name: req.source,
        blobRef: 'ref-1',
        target: req.to,
        options: {},
        sourceFormat: 'wav',
        queuedAt: 1_700_000_000,
        outName: `out-${calls}.${req.to}`,
        outSize: null,
        outMeta: null,
        ownerId: req.ownerId,
        status: 'queued',
        progress: 0,
        error: '',
        createdAt: new Date('2026-12-23T05:00:00Z'),
        updatedAt: new Date('2026-12-23T05:00:00Z'),
        startedAt: null,
        endedAt: null,
        leaseOwner: null,
        leaseUntil: null,
      };
    });

    try {
      const send = (to: string, key: string) =>
        call('POST', `/api/pastes/${id}/convert`, {
          body: JSON.stringify({ source: '', to }),
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
          identity: ALICE_U1,
        });

      const c1 = await send('mp3', 'conv-key-1');
      expect(c1.status).toBe(202);
      const j1 = await json<{ id: string }>(c1);
      expect(j1.id).toBe('job-1');

      const c2 = await send('mp3', 'conv-key-1');
      expect(c2.status).toBe(202);
      expect((await json<{ id: string }>(c2)).id).toBe('job-1');
      expect(calls).toBe(1);

      const c3 = await send('wav', 'conv-key-1');
      expect(c3.status).toBe(422);

      // Concurrent duplicate -> 409 Conflict.
      holdSubmit = true;
      const inflight = send('mp3', 'conv-concurrent');
      await submitEntered.promise;
      const dup = await send('mp3', 'conv-concurrent');
      expect(dup.status).toBe(409);
      submitRelease.resolve();
      expect((await inflight).status).toBe(202);
      expect(calls).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('POST /api/tokens and POST /api/admin/users/{user_id}/tokens: mint 1 token, never store secret in DB, 409 on replay, 422 on mismatch', async () => {
    const { store, config } = newTestApp();
    store.upsertUser({ id: 'u1', username: 'alice', name: 'Alice' });
    store.upsertUser({ id: 'u2', username: 'bob', name: 'Bob' });

    // Self token minting.
    const t1 = await call('POST', '/api/tokens', {
      body: JSON.stringify({ name: 'ci-bot' }),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'tok-key-1' },
      identity: ALICE_U1,
    });
    expect(t1.status).toBe(201);
    const minted1 = await json<MintTokenResp>(t1);
    expect(minted1.token.length).toBeGreaterThan(10);

    // Retry with same key -> 409 and still only 1 token in DB.
    const t2 = await call('POST', '/api/tokens', {
      body: JSON.stringify({ name: 'ci-bot' }),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'tok-key-1' },
      identity: ALICE_U1,
    });
    expect(t2.status).toBe(409);
    expect(store.listTokens('u1').length).toBe(1);

    // Mismatched body -> 422.
    const t3 = await call('POST', '/api/tokens', {
      body: JSON.stringify({ name: 'different-name' }),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'tok-key-1' },
      identity: ALICE_U1,
    });
    expect(t3.status).toBe(422);

    // Admin token minting.
    const a1 = await call('POST', '/api/admin/users/u2/tokens', {
      body: JSON.stringify({ name: 'admin-cli' }),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'admin-tok-1' },
      identity: ADMIN_ID,
    });
    expect(a1.status).toBe(201);
    const mintedAdmin = await json<MintTokenResp>(a1);

    const a2 = await call('POST', '/api/admin/users/u2/tokens', {
      body: JSON.stringify({ name: 'admin-cli' }),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'admin-tok-1' },
      identity: ADMIN_ID,
    });
    expect(a2.status).toBe(409);
    expect(store.listTokens('u2').length).toBe(1);

    // Verify plaintext secrets are NEVER stored in api_idempotency_keys.
    const rawDb = new Database(path.join(config.dataDir, DB_FILENAME), { readonly: true });
    try {
      const rows = rawDb.prepare('SELECT response_body FROM api_idempotency_keys').all() as { response_body: string | null }[];
      const allText = rows.map((r) => r.response_body ?? '').join('\n');
      expect(allText).not.toContain(minted1.token);
      expect(allText).not.toContain(mintedAdmin.token);
    } finally {
      rawDb.close();
    }
  });

  it('POST /api/pastes with generate_password: never persists plaintext passphrase in DB and sets Cache-Control: no-store', async () => {
    const { config } = newTestApp();
    const send = () =>
      call('POST', '/api/pastes', {
        body: JSON.stringify({ content: 'protected secret', generate_password: true }),
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'pw-gen-key-1' },
        identity: ALICE_U1,
      });

    const r1 = await send();
    expect(r1.status).toBe(201);
    expect(r1.headers.get('cache-control')).toBe('no-store');
    const p1 = await json<PasteResp>(r1);
    expect(p1.protected).toBe(true);
    expect(p1.password && p1.password.length > 10).toBe(true);

    // Replay returns 201 with the same paste id, without re-exposing the one-time passphrase.
    const r2 = await send();
    expect(r2.status).toBe(201);
    expect(r2.headers.get('cache-control')).toBe('no-store');
    const p2 = await json<PasteResp>(r2);
    expect(p2.id).toBe(p1.id);
    expect(p2.protected).toBe(true);
    expect(p2.password).toBeUndefined();

    // Plaintext passphrase must never be persisted in api_idempotency_keys.
    const rawDb = new Database(path.join(config.dataDir, DB_FILENAME), { readonly: true });
    try {
      const rows = rawDb.prepare('SELECT response_body FROM api_idempotency_keys').all() as { response_body: string | null }[];
      const allText = rows.map((r) => r.response_body ?? '').join('\n');
      expect(allText).not.toContain(p1.password!);
    } finally {
      rawDb.close();
    }

    // PATCH with generate_password also sets Cache-Control: no-store.
    const patch = await call('PATCH', `/api/pastes/${p1.id}`, {
      body: JSON.stringify({ generate_password: true }),
      headers: { 'Content-Type': 'application/json' },
      identity: ALICE_U1,
    });
    expect(patch.status).toBe(200);
    expect(patch.headers.get('cache-control')).toBe('no-store');
  });
});
