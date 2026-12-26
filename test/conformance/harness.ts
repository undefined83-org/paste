// Black-box HTTP helpers for the conformance suite.
//
// Every response the suite looks at goes through `call()`, which records a
// normalised snapshot of it: status, the headers clients depend on, and the
// body (parsed JSON, text, or a digest for binary). Snapshots recorded against
// the Go server live in golden/<step>.json and define the truth; a run against
// any other server diffs its snapshots against them.
//
// Normalisation removes what legitimately differs between two runs (random
// ids, tokens, timestamps, the base URL, per-run usernames) and nothing else.
import { beforeLivePages } from '../live-legacy';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BASE_URL = (process.env.CONFORMANCE_BASE_URL ?? '').replace(/\/+$/, '');
export const ADMIN_TOKEN = process.env.CONFORMANCE_ADMIN_TOKEN ?? '';
export const RECORD = process.env.CONFORMANCE_RECORD === '1';
export const GOLDEN_DIR = join(dirname(fileURLToPath(import.meta.url)), 'golden');

// Headers whose values are part of the contract. Date, Server, Connection,
// Keep-Alive, Transfer-Encoding and friends are transport details.
const CONTRACT_HEADERS = [
  'content-type',
  'content-length',
  'content-disposition',
  'cache-control',
  'etag',
  'www-authenticate',
  'x-content-type-options',
  'x-slug-reason',
  'allow',
  'location',
];

// Error strings whose tail is produced by a Go library (encoding/json,
// encoding/base64, mime/multipart). The prefix is the contract; the tail is
// an implementation detail no client can rely on.
const GO_DETAIL_PREFIXES = [
  'invalid json',
  'invalid params',
  'invalid arguments',
  'parse',
  'base64 decode',
  'decode content',
  'multipart',
  'expected multipart/form-data',
];

const TS_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g;

export class Normalizer {
  private values = new Map<string, string>();

  /** Replace every occurrence of `value` with `<label>` in snapshots. */
  add(value: string | undefined | null, label: string): void {
    if (!value) return;
    this.values.set(value, `<${label}>`);
  }

  str(s: string): string {
    let out = s;
    if (BASE_URL) out = out.split(BASE_URL).join('<BASE>');
    // Longest first so a token that contains a shorter registered value is
    // replaced whole.
    const entries = [...this.values.entries()].sort((a, b) => b[0].length - a[0].length);
    for (const [v, label] of entries) out = out.split(v).join(label);
    out = out.replace(TS_RE, '<TS>');
    for (const p of GO_DETAIL_PREFIXES) {
      if (out.startsWith(p + ': ')) {
        out = p + ': <detail>';
        break;
      }
    }
    return out;
  }

  value(v: unknown): unknown {
    if (typeof v === 'string') return this.str(v);
    if (Array.isArray(v)) return v.map((x) => this.value(x));
    if (v && typeof v === 'object') {
      const o: Record<string, unknown> = {};
      for (const k of Object.keys(v as object).sort()) o[k] = this.value((v as Record<string, unknown>)[k]);
      return o;
    }
    return v;
  }
}

export const norm = new Normalizer();

export interface Res {
  status: number;
  headers: Headers;
  text: string;
  bytes: Buffer;
  json: any;
}

export interface CallOpts {
  method?: string;
  token?: string | null;
  headers?: Record<string, string>;
  json?: unknown;
  body?: BodyInit;
  /** Snapshot name; omit to skip golden comparison for this call. */
  snap?: string;
  /** Drop these JSON keys from the snapshot (values that are asserted inline). */
  omit?: string[];
  /** Transform the parsed JSON before it is snapshotted (e.g. filter a shared list). */
  shape?: (json: any) => any;
  /** Runs before the snapshot is taken, e.g. to register a freshly created id. */
  before?: (res: Res) => void;
}

export async function call(path: string, opts: CallOpts = {}): Promise<Res> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
  let body = opts.body;
  if (opts.json !== undefined) {
    body = JSON.stringify(opts.json);
    headers['content-type'] ??= 'application/json';
  }
  const res = await fetch(BASE_URL + path, {
    method: opts.method ?? (body !== undefined ? 'POST' : 'GET'),
    headers,
    body,
    redirect: 'manual',
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  const text = bytes.toString('utf8');
  let json: Res['json'] = undefined;
  if ((res.headers.get('content-type') ?? '').includes('json') && text.trim() !== '') {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  const out: Res = { status: res.status, headers: res.headers, text, bytes, json };
  opts.before?.(out);
  if (opts.snap) checkSnap(opts.snap, snapshot(out, opts));
  return out;
}

export function snapshot(res: Res, opts: Pick<CallOpts, 'omit' | 'shape'> = {}): unknown {
  const ct = res.headers.get('content-type') ?? '';
  const headers: Record<string, string> = {};
  for (const h of CONTRACT_HEADERS) {
    const v = res.headers.get(h);
    if (v === null) continue;
    // JSON bodies carry per-run values of fixed width, but the Go encoder
    // appends "\n" and escapes <>& — byte length is not part of the JSON
    // contract, the parsed document is.
    if (h === 'content-length' && res.json !== undefined) continue;
    // Go streams pages over 4 KiB chunked; whether an HTML page carries a
    // Content-Length is transport, not contract.
    if (h === 'content-length' && /^text\/html/.test(ct)) continue;
    // A paste's ETag names its bytes' sha256 prefix (paste#26), which varies with the
    // per-run content; its shape is the contract.
    headers[h] = h === 'etag' ? norm.str(v).replace(/\.[0-9a-f]{16}\./, '.<sha16>.') : norm.str(v);
  }
  let body: unknown;
  if (res.json !== undefined) {
    let j = beforeLivePages(defaultExpiryAsGo(opts.shape ? opts.shape(structuredClone(res.json)) : structuredClone(res.json)));
    if (opts.omit) j = omitKeys(j, new Set(opts.omit));
    body = { json: norm.value(j) };
  } else if (res.bytes.length === 0) {
    body = null;
  } else if (/^text\/html/.test(ct)) {
    // HTML pages are the web porter's contract, checked elsewhere.
    body = { html: true };
  } else if ((/^text\/|charset=/.test(ct) && !res.bytes.includes(0) && Buffer.from(res.text, 'utf8').equals(res.bytes)) || isUtf8Text(res.bytes)) {
    body = { text: norm.str(res.text) };
  } else {
    body = { sha256: createHash('sha256').update(res.bytes).digest('hex'), length: res.bytes.length };
  }
  return { status: res.status, headers, body };
}

/**
 * paste#11 (operator 2026-10-09): a create without expires_in now expires in 90 days, where the
 * Go server (and so every golden) made it permanent. That one deliberate difference is folded
 * back: an `expires_at` exactly 90 days after its own `created_at` is dropped. No case asks
 * for 90d explicitly, so nothing else can hide behind this. Token policy expires_at
 * must stay visible; scoped token objects are excluded.
 */
const NINETY_DAYS_MS = 90 * 24 * 3_600_000;
export function defaultExpiryAsGo(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(defaultExpiryAsGo);
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = defaultExpiryAsGo(x);
    if (!('scopes' in o) && typeof o.created_at === 'string' && typeof o.expires_at === 'string' && Math.abs(Date.parse(o.expires_at) - Date.parse(o.created_at) - NINETY_DAYS_MS) <= 1000) delete o.expires_at; // whole-second stamps a moment apart
    return o;
  }
  return v;
}

function isUtf8Text(b: Buffer): boolean {
  return !b.includes(0) && Buffer.from(b.toString('utf8'), 'utf8').equals(b) && b.length < 4096;
}

function omitKeys(v: unknown, keys: Set<string>): unknown {
  if (Array.isArray(v)) return v.map((x) => omitKeys(x, keys));
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (!keys.has(k)) o[k] = omitKeys(x, keys);
    return o;
  }
  return v;
}

export const mismatches: string[] = [];

export function checkSnap(name: string, snap: unknown): void {
  const file = join(GOLDEN_DIR, `${name}.json`);
  if (RECORD) {
    mkdirSync(GOLDEN_DIR, { recursive: true });
    writeFileSync(file, JSON.stringify(snap, null, 2) + '\n');
    return;
  }
  if (!existsSync(file)) {
    mismatches.push(`${name}: no golden (record against the Go server first)`);
    return;
  }
  const want = JSON.parse(readFileSync(file, 'utf8'));
  const got = JSON.parse(JSON.stringify(snap));
  if (JSON.stringify(want) !== JSON.stringify(got)) {
    mismatches.push(`${name}:\n  want ${JSON.stringify(want)}\n  got  ${JSON.stringify(got)}`);
  }
}

/** Run-unique lowercase suffix, so the suite can run against a non-empty server. */
export function suffix(): string {
  return Math.random().toString(36).slice(2, 8).replace(/[^a-z0-9]/g, 'x').padEnd(6, 'x');
}

export function multipart(fields: Record<string, string | { data: Buffer | string; filename: string; type?: string }>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v === 'string') fd.append(k, v);
    else fd.append(k, new Blob([typeof v.data === 'string' ? v.data : new Uint8Array(v.data)], { type: v.type ?? 'application/octet-stream' }), v.filename);
  }
  return fd;
}

// 1x1 transparent PNG.
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

// Smallest ftyp box Go's http.DetectContentType recognises as video/mp4.
export const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x1c]),
  Buffer.from('ftypisom'),
  Buffer.from([0, 0, 2, 0]),
  Buffer.from('isomiso2mp41'),
  Buffer.alloc(16),
]);

export function sha256(b: Buffer | string): string {
  return createHash('sha256').update(b).digest('hex');
}

export async function mcp(token: string | null, body: unknown, snap?: string, opts: Partial<CallOpts> = {}): Promise<Res> {
  return call('/mcp', {
    method: 'POST',
    token,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    snap,
    ...opts,
  });
}

let rpcId = 0;
export async function tool(token: string, name: string, args: unknown, snap?: string, opts: Partial<CallOpts> = {}): Promise<any> {
  const res = await mcp(token, { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }, snap, {
    ...opts,
    // The JSON-RPC id is a per-run counter; normalise it away.
    shape: (j) => {
      const k = { ...j, id: typeof j.id === 'number' ? '<n>' : j.id };
      return opts.shape ? opts.shape(k) : k;
    },
  });
  return res.json;
}
