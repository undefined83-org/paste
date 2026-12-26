// Port of internal/mcp/mcp_test.go. Every assertion is kept.
import { describe, expect, it } from 'vitest';
import type { Identity } from '#lib/server/auth/identity.ts';
import { newStore } from '#lib/server/storage/testutil.ts';
import { McpServer, PROTOCOL_VERSION } from './server';

const alice: Identity = {
  userId: 'u1', username: 'alice', email: '', name: '', avatarUrl: '', isAdmin: false, source: 'token', tokenScopes: ['read', 'write'],
};

function newServer(): McpServer {
  return new McpServer({
    store: newStore(),
    publicUrl: 'http://test.local',
    maxBody: 10 << 20,
    issuer: 'https://gitlab.example.com',
  });
}

function post(body: string | Uint8Array): Request {
  return new Request('http://test.local/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body as BodyInit,
  });
}

interface RpcResult {
  protocolVersion?: string;
  capabilities?: Record<string, unknown>;
  tools?: Array<{ name: string }>;
  isError?: boolean;
  structuredContent?: {
    id?: string;
    content?: string;
    kind?: string;
    size?: number;
    pastes?: Array<{ id: string }>;
    [k: string]: unknown;
  };
}
interface RpcResponse {
  error?: { code: number; message: string };
  result: RpcResult;
}

async function rpcCall(s: McpServer, method: string, params?: unknown): Promise<RpcResponse> {
  const body: Record<string, unknown> = { jsonrpc: '2.0', id: 1, method };
  if (params !== undefined) body.params = params;
  const res = await s.handle(post(JSON.stringify(body)), alice);
  const text = await res.text();
  if (res.status !== 200) throw new Error(`rpc ${method}: status ${res.status} body ${text}`);
  return JSON.parse(text) as RpcResponse;
}

describe('mcp (Go mcp_test.go)', () => {
  it('TestInitialize', async () => {
    const s = newServer();
    const resp = await rpcCall(s, 'initialize', { protocolVersion: '2025-06-18' });
    expect(resp.error).toBeUndefined();
    const m = resp.result;
    expect(m.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(m.capabilities).toHaveProperty('tools');
  });

  it('TestToolsList', async () => {
    const s = newServer();
    const resp = await rpcCall(s, 'tools/list');
    expect(resp.error).toBeUndefined();
    const tools = resp.result.tools ?? [];
    expect(tools.length).toBeGreaterThanOrEqual(6);
    const want = new Set(['upload_text', 'upload_image', 'upload_file', 'get_paste', 'list_pastes', 'delete_paste']);
    for (const t of tools) want.delete(t.name);
    expect([...want]).toEqual([]);
  });

  it('TestUploadTextRoundTrip', async () => {
    const s = newServer();
    let resp = await rpcCall(s, 'tools/call', {
      name: 'upload_text',
      arguments: { content: 'hello mcp', language: 'txt', expires_in: '1h' },
    });
    expect(resp.error).toBeUndefined();
    const pid = resp.result.structuredContent!.id!;
    expect(pid).not.toBe('');

    // fetch back
    resp = await rpcCall(s, 'tools/call', { name: 'get_paste', arguments: { id: pid } });
    expect(resp.result.structuredContent!.content).toBe('hello mcp');
  });

  it('TestUploadImageBinary', async () => {
    const s = newServer();
    const pngHead = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const resp = await rpcCall(s, 'tools/call', {
      name: 'upload_image',
      arguments: { content: pngHead.toString('base64'), filename: 'x.png' },
    });
    expect(resp.error).toBeUndefined();
    expect(resp.result.structuredContent!.kind).toBe('image');
  });

  it('TestListAndDelete', async () => {
    const s = newServer();
    for (let i = 0; i < 3; i++) {
      await rpcCall(s, 'tools/call', { name: 'upload_text', arguments: { content: `paste ${i}` } });
    }
    let resp = await rpcCall(s, 'tools/call', { name: 'list_pastes', arguments: { limit: 10 } });
    const pastes = resp.result.structuredContent!.pastes!;
    expect(pastes.length).toBe(3);
    const id = pastes[0].id;
    resp = await rpcCall(s, 'tools/call', { name: 'delete_paste', arguments: { id } });
    expect(resp.result).not.toHaveProperty('isError');
  });

  it('TestProtectedResourceMetadata', async () => {
    const s = newServer();
    const res = s.protectedResourceMetadata();
    expect(res.status).toBe(200);
    const doc = await res.json();
    expect(doc.resource).toBe('http://test.local/mcp');
    expect(Array.isArray(doc.authorization_servers) && doc.authorization_servers.length > 0).toBe(true);
  });

  it('TestNotificationNoResponse', async () => {
    const s = newServer();
    const res = await s.handle(post('{"jsonrpc":"2.0","method":"notifications/initialized"}'), alice);
    expect(res.status).toBe(202);
  });
});

describe('mcp large uploads', () => {
  it('decodes a multi-MiB base64 upload without materialising it as a string', async () => {
    const s = new McpServer({ store: newStore(), publicUrl: 'http://test.local', maxBody: 64 << 20, issuer: '' });
    const raw = Buffer.alloc(24 << 20);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 31 + (i >> 9)) & 0xff;
    const b64 = raw.toString('base64');
    const body = Buffer.concat([
      Buffer.from('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"upload_video","arguments":{"content_type":"video/mp4","content":"'),
      Buffer.from(b64, 'latin1'),
      Buffer.from('"}}}'),
    ]);
    const t0 = Date.now();
    const res = await s.handle(post(body), alice);
    const out = JSON.parse(await res.text());
    expect(out.result.isError).toBeUndefined();
    expect(out.result.structuredContent.size).toBe(raw.length);
    expect(out.result.structuredContent.kind).toBe('video');
    const f = s.store.openBlob(out.result.structuredContent.id);
    try {
      expect(f.readAll().equals(raw)).toBe(true);
    } finally {
      f.close();
    }
    expect(Date.now() - t0).toBeLessThan(20_000);
  }, 25_000);

  it('rejects a body over MaxBody like chi RequestSize + MaxBytesReader', async () => {
    const s = new McpServer({ store: newStore(), publicUrl: 'http://test.local', maxBody: 1024, issuer: '' });
    const res = await s.handle(post('{"jsonrpc":"2.0","id":1,"method":"ping","params":"' + 'a'.repeat(2000) + '"}'), alice);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"jsonrpc":"2.0","error":{"code":-32700,"message":"read body: http: request body too large"}}\n');
  });
});
