// Captures the Go server's /mcp wire behaviour as golden fixtures for
// src/lib/server/mcp/conformance.test.ts. Temporary, like PORTING.md: it
// needs the Go tree, which is deleted at cutover.
//
// Usage (fresh DATA_DIR, open mode, 1 MiB body cap, bootstrap token):
//   go build -tags sqlite_fts5 -o /tmp/x/paste-server ./cmd/server
//   PASTE_ADMIN_BOOTSTRAP_TOKEN=$TOK MAX_BODY_BYTES=1048576 \
//     SESSION_SECRET=0123456789abcdef0123456789abcdef LISTEN=127.0.0.1:18931 \
//     PUBLIC_URL=http://test.local DATA_DIR=$(mktemp -d) TZ=UTC /tmp/x/paste-server &
//   MCP_URL=http://127.0.0.1:18931/mcp MCP_TOKEN=$TOK node test/fixtures/capture-mcp-go.mjs
//
// Writes test/fixtures/mcp-go-tools-list.json (raw tools/list body) and
// test/fixtures/mcp-go-conformance.json (every case: request, status,
// content-type, raw body). Bodies are stored base64 so invalid UTF-8
// survives. The token is only sent, never written.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cases } from './mcp-cases.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const url = process.env.MCP_URL ?? 'http://127.0.0.1:18931/mcp';
const token = process.env.MCP_TOKEN ?? '';

const out = [];
for (const c of cases()) {
  const headers = { 'Content-Type': 'application/json' };
  if (c.auth) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(url, { method: c.method ?? 'POST', headers, body: c.method && c.method !== 'POST' ? undefined : c.body });
  const body = Buffer.from(await res.arrayBuffer());
  out.push({
    name: c.name,
    auth: !!c.auth,
    method: c.method ?? 'POST',
    status: res.status,
    content_type: res.headers.get('content-type'),
    allow: res.headers.get('allow'),
    content_length: res.headers.get('content-length'),
    body_b64: body.toString('base64'),
    body_text: body.toString('utf8').slice(0, 400),
  });
  if (c.name === 'tools/list') fs.writeFileSync(path.join(here, 'mcp-go-tools-list.json'), body);
}
fs.writeFileSync(path.join(here, 'mcp-go-conformance.json'), JSON.stringify(out, null, 1) + '\n');
console.log(`captured ${out.length} cases`);
