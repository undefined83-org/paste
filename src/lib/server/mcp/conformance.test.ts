import { goJSON } from '../api/http';
import { beforeLivePages } from '../../../../test/live-legacy';
// Golden conformance against the Go server. test/fixtures/mcp-go-*.json were
// captured from `go run -tags sqlite_fts5 ./cmd/server` (open mode, 1 MiB
// MAX_BODY_BYTES, bootstrap-token identity local-admin) by
// test/fixtures/capture-mcp-go.mjs, replaying test/fixtures/mcp-cases.mjs.
// Here the same sequence runs against McpServer and the responses must be
// byte-identical after timestamps are normalised.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Identity } from '#lib/server/auth/identity.ts';
import { anonymous } from '#lib/server/auth/identity.ts';
import { newStore } from '#lib/server/storage/testutil.ts';
import { McpServer, methodNotAllowed } from './server';
import { cases } from '../../../../test/fixtures/mcp-cases.mjs';

const fixtures = path.resolve(__dirname, '../../../../test/fixtures');

interface Golden {
  name: string;
  auth: boolean;
  method: string;
  status: number;
  content_type: string | null;
  allow: string | null;
  content_length: string | null;
  body_b64: string;
}

interface Case {
  name: string;
  body: string | Buffer | undefined;
  auth: boolean;
  method?: string;
  compare?: 'set' | 'shape';
}

const admin: Identity = {
  userId: 'local:local-admin', username: 'local-admin', email: '', name: 'local-admin', avatarUrl: '', isAdmin: true, source: 'token', tokenScopes: ['read', 'write'],
};

const TS = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/g;

/** Timestamps differ between runs; everything else must match byte-for-byte. */
/**
 * Undoes the one deliberate change since the capture (paste#11, operator 2026-10-09): a create
 * without expires_in now expires in 90 days (Go: permanent), and the upload tools say so. The
 * rest must still match Go byte for byte, length included.
 */
function asGo(body: Buffer): Buffer {
  let s = body.toString('utf8');
  if (s.includes('"tools":[')) {
    s = goJSON(beforeLivePages(JSON.parse(s)));
  }
  // Preserve raw JSON-RPC IDs, including non-canonical exponent spellings.
  s = s.replace(/"live":(?:false|true),/g, '').replace(/"live_status":"[^"]*",/g, '');
  s = s.replace(/"next_cursor":"[^"]*",/g, '').replace(/,"next_cursor":"[^"]*"/g, '');
  s = s.replace(/,"live":\{"description":"(?:[^"\\]|\\.)*","type":"boolean"\}(?=\})/g, '');
  s = s.replace(/"live":\{"description":"(?:[^"\\]|\\.)*","type":"boolean"\},/g, '');
  s = s.replace(/"created_at":"([^"]+)","expires_at":"([^"]+)",/g, (m, c, e) => (Math.abs(Date.parse(e) - Date.parse(c) - 90 * 24 * 3_600_000) <= 1000 ? `"created_at":"${c}",` : m));
  s = s.replaceAll('"expires_in":{"description":"Default 90d","enum":["1h","1d","7d","30d","90d","permanent"]', '"expires_in":{"description":"Default 7d","enum":["1h","1d","7d","30d","permanent"]');
  // Only upload_text carried a description in Go; the other three had none.
  let first = true;
  s = s.replaceAll('"expires_in":{"description":"Default 7d","enum":["1h","1d","7d","30d","permanent"]', (m) => {
    if (first) { first = false; return m; }
    return '"expires_in":{"enum":["1h","1d","7d","30d","permanent"]';
  });
  // paste#80: file-type rejects the 8/16-byte truncated PNG stubs in mcp-cases.mjs as octet-stream.
  for (const id of ['go-img-2', 'go-img-nl', 'go-vid-2']) {
    const re = new RegExp(
      `"content_type":"application/octet-stream"(,"created_at":"[^"]+","id":"${id}")`,
      'g',
    );
    s = s.replace(re, '"content_type":"image/png"$1');
    if (id !== 'go-vid-2') {
      s = s.replace(`"id":"${id}","kind":"file"`, `"id":"${id}","kind":"image"`);
      s = s.replace(`${id}  file  `, `${id}  image  `);
    }
  }
  return Buffer.from(s, 'utf8');
}

function normalize(body: Buffer, compare: Case['compare']): string {
  const s = body.toString('latin1').replace(TS, '<TIME>');
  if (!compare || s === '') return s;
  // list_pastes rows created in the same second tie on created_at, so the
  // order (and, under a limit, the selection) is not deterministic.
  const j = JSON.parse(Buffer.from(s, 'latin1').toString('utf8'));
  const r = j.result;
  const rows = r.structuredContent.pastes as Record<string, unknown>[];
  const lines = (r.content[0].text as string).split('\n');
  if (compare === 'set') {
    rows.sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));
    r.content[0].text = lines.sort().join('\n');
  } else {
    // Which rows is timing-dependent; their encoding is covered by 'set'.
    r.structuredContent.pastes = rows.length + ' rows';
    r.content[0].text = lines.length + ' lines';
  }
  return JSON.stringify(j);
}

async function run(s: McpServer, c: Case): Promise<Response> {
  const identity = c.auth ? admin : anonymous();
  const method = c.method ?? 'POST';
  if (method === 'GET') return s.handleGet();
  if (method !== 'POST') return methodNotAllowed(['GET', 'POST', 'GET']); // as src/routes/mcp/+server.ts
  const req = new Request('http://test.local/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: c.body === undefined ? undefined : (c.body as BodyInit),
  });
  return s.handle(req, identity);
}

describe('MCP wire conformance with the Go server', () => {
  it('tools/list is byte-identical to the Go capture', async () => {
    const golden = fs.readFileSync(path.join(fixtures, 'mcp-go-tools-list.json'));
    const s = new McpServer({ store: newStore(), publicUrl: 'http://test.local', maxBody: 1 << 20, issuer: '' });
    const res = await s.handle(
      new Request('http://test.local/mcp', { method: 'POST', body: '{"jsonrpc":"2.0","id":4,"method":"tools/list"}' }),
      admin,
    );
    const body = Buffer.from(goJSON(beforeLivePages(JSON.parse(await res.text()))));
    expect(body.toString('utf8')).toBe(golden.toString('utf8'));
    expect(body.equals(golden)).toBe(true);
    // And the parsed tool list has all fourteen tools (Go's ten, update_paste, and paste#37's
    // convert, convert_status and convert_cancel).
    const tools = JSON.parse(golden.toString('utf8')).result.tools.map((t: { name: string }) => t.name);
    expect(tools).toEqual([
      'upload_text', 'upload_image', 'upload_video', 'upload_file', 'get_paste',
      'list_pastes', 'delete_paste', 'update_paste', 'add_attachment', 'list_attachments', 'delete_attachment',
      'convert', 'convert_status', 'convert_cancel',
    ]);
  });

  it('protected-resource metadata matches Go byte-for-byte', async () => {
    // Captured from the Go server in open mode (no issuer).
    const open = new McpServer({ store: newStore(), publicUrl: 'http://test.local/', maxBody: 1, issuer: '' });
    let res = open.protectedResourceMetadata();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await res.text()).toBe('{"bearer_methods_supported":["header"],"resource":"http://test.local/mcp"}\n');
    const withIssuer = new McpServer({ store: newStore(), publicUrl: 'http://test.local', maxBody: 1, issuer: 'https://gitlab.example.com' });
    res = withIssuer.protectedResourceMetadata();
    expect(await res.text()).toBe(
      '{"authorization_servers":["https://gitlab.example.com"],"bearer_methods_supported":["header"],"resource":"http://test.local/mcp"}\n',
    );
  });

  afterEach(() => vi.useRealTimers());

  it('replays every captured case with identical status, headers and body', async () => {
    // One fixed second: list_attachments sorts by created_at, then name, so a
    // second boundary between two adds reordered the list and failed CI.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const golden: Golden[] = JSON.parse(fs.readFileSync(path.join(fixtures, 'mcp-go-conformance.json'), 'utf8'));
    const list: Case[] = cases();
    expect(list.map((c) => c.name)).toEqual(golden.map((g) => g.name));
    const s = new McpServer({ store: newStore(), publicUrl: 'http://test.local', maxBody: 1048576, issuer: '' });
    const failures: string[] = [];
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const g = golden[i];
      const res = await run(s, c);
      const body = asGo(Buffer.from(await res.arrayBuffer()));
      const want = normalize(Buffer.from(g.body_b64, 'base64'), c.compare);
      const got = normalize(body, c.compare);
      if (res.status !== g.status) failures.push(`${c.name}: status ${res.status} want ${g.status}`);
      if (res.headers.get('content-type') !== g.content_type) {
        failures.push(`${c.name}: content-type ${res.headers.get('content-type')} want ${g.content_type}`);
      }
      const cl = res.headers.get('content-length') === null ? null : String(body.length);
      // 'shape' rows differ in length; only chunked-vs-sized must agree there.
      if (c.compare === 'shape' ? (cl === null) !== (g.content_length === null) : cl !== g.content_length) {
        failures.push(`${c.name}: content-length ${res.headers.get('content-length')} want ${g.content_length}`);
      }
      if (g.allow !== null) {
        const norm = (v: string | null) => (v ?? '').split(/,\s*/).sort().join(',');
        if (norm(res.headers.get('allow')) !== norm(g.allow)) failures.push(`${c.name}: allow ${res.headers.get('allow')} want ${g.allow}`);
      }
      if (got !== want) failures.push(`${c.name}:\n  got  ${got.slice(0, 600)}\n  want ${want.slice(0, 600)}`);
    }
    expect(failures).toEqual([]);
  });
});
