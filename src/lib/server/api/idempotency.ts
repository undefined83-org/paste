// HTTP-layer Idempotency-Key wrapper shared across the 6 POST create/convert/token routes (paste#78).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { IDEMPOTENCY_KEY_RE, type Store } from '#lib/server/storage/index.ts';
import type { MultipartForm } from './multipart';
import { writeError } from './http';

const REPLAY_HEADERS = ['x-paste-redactions', 'cache-control'] as const;

export type ParsedIdempotencyKey = { ok: true; key: string | null } | { ok: false; res: Response };

/**
 * Parse optional Idempotency-Key header.
 * Absent -> null (route runs normally). Present but invalid -> 400.
 */
export function parseIdempotencyKey(request: Request): ParsedIdempotencyKey {
  const raw = request.headers.get('idempotency-key');
  if (raw === null) return { ok: true, key: null };
  if (!IDEMPOTENCY_KEY_RE.test(raw)) {
    return { ok: false, res: writeError(400, 'invalid Idempotency-Key header') };
  }
  return { ok: true, key: raw };
}

/** Length-prefixed SHA-256 hex digest over arbitrary string/byte parts. */
export function hashRequestParts(parts: readonly (string | Uint8Array)[]): string {
  const h = crypto.createHash('sha256');
  for (const part of parts) {
    const buf = typeof part === 'string' ? Buffer.from(part, 'utf8') : part;
    h.update(`${buf.byteLength}:`);
    h.update(buf);
    h.update('\n');
  }
  return h.digest('hex');
}

/** Streaming SHA-256 hex digest of a temp file on disk (no full-file RAM buffer). */
export async function hashFile(filePath: string): Promise<string> {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) {
    h.update(chunk as Buffer);
  }
  return h.digest('hex');
}

/** Canonical query string with sorted (key, value) pairs. */
export function canonicalQuery(url: URL): string {
  const pairs = [...url.searchParams.entries()].sort(([ak, av], [bk, bv]) => ak.localeCompare(bk) || av.localeCompare(bv));
  return JSON.stringify(pairs);
}

/** Deterministic SHA-256 over a parsed multipart form (fields + streaming file hashes) and extra context. */
export async function hashMultipartForm(url: URL, form: MultipartForm, extras: readonly string[] = []): Promise<string> {
  const parts: (string | Uint8Array)[] = [...extras, canonicalQuery(url)];
  const valKeys = [...form.values.keys()].sort();
  for (const k of valKeys) {
    parts.push(`v:${k}`);
    parts.push(JSON.stringify(form.values.get(k) ?? []));
  }
  const fileKeys = [...form.files.keys()].sort();
  for (const k of fileKeys) {
    const files = form.files.get(k) ?? [];
    for (const f of files) {
      parts.push(`f:${k}:${f.filename}:${f.contentType}:${f.size}`);
      parts.push(await hashFile(f.path));
    }
  }
  return hashRequestParts(parts);
}

/** Strips the plaintext `token` field before recording non-secret metadata in SQLite. */
export function redactMintedTokenBody(rawJson: string): string {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    delete parsed.token;
    return JSON.stringify(parsed);
  } catch {
    return '{}';
  }
}

/** Strips a one-time generated `password` field before caching a replayable paste response in SQLite. */
export function redactGeneratedPasswordBody(rawJson: string): string {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!Object.hasOwn(parsed, 'password')) return rawJson;
    delete parsed.password;
    return JSON.stringify(parsed) + '\n';
  } catch {
    return rawJson;
  }
}

export interface IdempotencyRunOptions {
  store: Store;
  ownerId: string;
  route: string;
  key: string | null;
  requestHash: string;
  /** Set for token-minting routes so plaintext secrets are never stored in DB. */
  secretResponse?: { redactBody: (rawJson: string) => string };
  /** Optional body redactor applied before caching a replayable 2xx body in DB. */
  redactReplayBody?: (rawJson: string) => string;
  run: () => Promise<Response>;
}

/**
 * Execute `run` under an atomic two-phase SQLite idempotency claim when `key`
 * is present. Replays 2xx responses (including X-Paste-Redactions), returns
 * 409 while in flight or on token replay, returns 422 on request_hash mismatch,
 * and deletes the in_progress claim if `run` fails or returns >= 400.
 */
export async function withIdempotency(opts: IdempotencyRunOptions): Promise<Response> {
  const { store, ownerId, route, key, requestHash, secretResponse, redactReplayBody, run } = opts;
  if (key === null) return run();

  const claim = store.idempotency.begin(ownerId, route, key, requestHash);
  switch (claim.kind) {
    case 'in_progress':
      return writeError(409, 'request with this Idempotency-Key is already in progress');
    case 'mismatch':
      return writeError(422, 'Idempotency-Key reused with different request parameters');
    case 'secret_already_minted':
      return writeError(409, 'Idempotency-Key already used; token secret is only returned once');
    case 'replay': {
      const headers: Record<string, string> = {
        ...claim.responseHeaders,
        'Content-Type': 'application/json; charset=utf-8',
      };
      return new Response(claim.responseBody, { status: claim.statusCode, headers });
    }
    case 'claimed':
      break;
  }

  let res: Response;
  try {
    res = await run();
  } catch (e) {
    store.idempotency.release(ownerId, route, key);
    throw e;
  }

  if (res.status >= 200 && res.status < 300) {
    const bodyText = await res.clone().text();
    if (secretResponse) {
      store.idempotency.completeNoReplay(ownerId, route, key, res.status, secretResponse.redactBody(bodyText));
    } else {
      const savedHeaders: Record<string, string> = {};
      for (const h of REPLAY_HEADERS) {
        const val = res.headers.get(h);
        if (val !== null) savedHeaders[h] = val;
      }
      const cachedBody = redactReplayBody ? redactReplayBody(bodyText) : bodyText;
      store.idempotency.complete(ownerId, route, key, res.status, cachedBody, savedHeaders);
    }
  } else {
    store.idempotency.release(ownerId, route, key);
  }
  return res;
}
