// Real AWS SDK + local HTTP endpoint: a refused streaming PutObject can
// have an empty Message. Never replace that with an empty MCP tool result.
import { createServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { ALICE_U1, call, callPipeline, jsonInit, newTestApp } from '../../../../test/helpers';
import { S3ObjectStore } from '../storage/s3';
import { MemoryObjectStore } from '../storage';
import { ConflictError } from '../storage';

let server: Server;
let endpoint: string;
beforeAll(async () => {
  server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume the streamed upload */ }
    res.writeHead(403, { 'Content-Type': 'application/xml' });
    res.end('<Error><Code>AccessDenied</Code><Message></Message></Error>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
});
afterEach(() => vi.restoreAllMocks());

function rig() {
  const objects = new S3ObjectStore({ endpoint, region: 'us-east-1', bucket: 'test',
    accessKeyId: 'test-only-key', secretAccessKey: 'test-only-secret', forcePathStyle: true });
  return newTestApp({}, { objects });
}

function captureErrors() {
  const lines: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((line) => { lines.push(String(line)); return true; });
  return () => lines.flatMap((line) => {
    try { const row = JSON.parse(line); return row.level === 'error' ? [row] : []; }
    catch { return []; }
  });
}

it('logs the underlying SDK error and returns a non-secret 500 with request_id', async () => {
  const a = rig();
  const errors = captureErrors();
  const res = await call('POST', '/api/pastes', jsonInit({ content: '# Report café שלום 🪣', slug: 'failed-report' }, ALICE_U1));
  expect(res.status).toBe(500);
  expect(await res.json()).toEqual({ error: 'internal server error', request_id: 'test' });
  expect(errors()).toContainEqual(expect.objectContaining({ request_id: 'test',
    msg: 'request_failed', s3_status: 403, s3_code: 'AccessDenied' }));
  expect(JSON.stringify(errors())).not.toMatch(/Report|café|test-only-secret|test-only-key/);
  expect(a.store.pasteIdExists('failed-report')).toBe(false);
});

it('returns useful nonempty MCP text with request_id for an uninformative SDK Message', async () => {
  const a = rig();
  const errors = captureErrors();
  const res = await call('POST', '/mcp', jsonInit({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'upload_text', arguments: { content: 'private report', slug: 'failed-mcp' } } }, ALICE_U1));
  expect(res.status).toBe(200);
  expect((await res.json()).result).toEqual({ isError: true,
    content: [{ type: 'text', text: 'upload failed: storage error (request_id test)' }] });
  expect(errors()).toContainEqual(expect.objectContaining({ request_id: 'test', s3_code: 'AccessDenied', s3_status: 403 }));
  expect(a.store.pasteIdExists('failed-mcp')).toBe(false);
});

it.each(['', '   '])('never returns an empty MCP error for exception message %j', async (message) => {
  const objects = new MemoryObjectStore();
  objects.failPut = () => new Error(message);
  newTestApp({}, { objects });
  const errors = captureErrors();
  const res = await call('POST', '/mcp', jsonInit({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'upload_text', arguments: { content: 'private report' } } }, ALICE_U1));
  expect((await res.json()).result).toEqual({ isError: true,
    content: [{ type: 'text', text: 'upload failed: storage error (request_id test)' }] });
  expect(errors()).toContainEqual(expect.objectContaining({ msg: 'request_failed', err: { category: 'error', type: 'Error' }, request_id: 'test' }));
});

it('keeps concurrent MCP failures correlated to their own pipeline request IDs', async () => {
  rig();
  const errors = captureErrors();
  const ids = ['upload-a', 'upload-b'];
  const results = await Promise.all(ids.map(async (id) => {
    const init = jsonInit({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'upload_text', arguments: { content: 'private report' } } });
    init.headers!['X-Request-ID'] = id;
    return (await (await callPipeline('POST', '/mcp', init)).json()).result;
  }));
  for (const [i, id] of ids.entries()) {
    expect(results[i].content[0].text).toBe(`upload failed: storage error (request_id ${id})`);
    expect(errors()).toContainEqual(expect.objectContaining({ request_id: id, s3_status: 403 }));
  }
});

it('keeps a concurrent slug conflict as validation after a successful object write', async () => {
  const objects = new MemoryObjectStore();
  const a = newTestApp({}, { objects });
  vi.spyOn(a.store, 'createPaste').mockImplementation(() => { throw new ConflictError(); });
  const res = await call('POST', '/mcp', jsonInit({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'upload_text', arguments: { content: 'report', slug: 'racing-report' } } }, ALICE_U1));
  expect((await res.json()).result).toEqual({ isError: true,
    content: [{ type: 'text', text: new ConflictError().message }] });
  expect(a.store.pasteIdExists('racing-report')).toBe(false);
  expect(objects.objects.size).toBe(0);
});

it('logs a slug lookup failure without exposing its internal message through MCP', async () => {
  const a = newTestApp();
  vi.spyOn(a.store, 'pasteIdExists').mockImplementation(() => { throw new Error('internal database path'); });
  const errors = captureErrors();
  const res = await call('POST', '/mcp', jsonInit({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'upload_text', arguments: { content: 'report', slug: 'lookup-report' } } }, ALICE_U1));
  expect((await res.json()).result).toEqual({ isError: true,
    content: [{ type: 'text', text: 'upload failed: storage error (request_id test)' }] });
  expect(errors()).toContainEqual(expect.objectContaining({ request_id: 'test', msg: 'request_failed', err: { category: 'error', type: 'Error' } }));
  expect(JSON.stringify(errors())).not.toContain('internal database path');
});
