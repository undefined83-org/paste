import { isHttpError } from '@sveltejs/kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALICE_U1, call, jsonInit, multipartBody, newTestApp } from '../../../test/helpers';
import { sanitizeFilename } from './api/raw';
import { McpServer } from './mcp/server';
import { notFound, webServerError } from './web';

afterEach(() => vi.restoreAllMocks());

describe('web error redaction and logging', () => {
  it('webServerError and notFound log request_failed and hide internal details behind 500', () => {
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    let caught: unknown;
    try {
      webServerError({ requestId: 'req-web-500' }, new Error('SQLITE_CANTOPEN: /var/data/secret.sqlite'));
    } catch (e) {
      caught = e;
    }
    expect(isHttpError(caught)).toBe(true);
    expect((caught as { status: number; body: { message: string } }).status).toBe(500);
    expect((caught as { body: { message: string } }).body.message).toBe('internal server error');
    expect(JSON.parse(String(out.mock.calls[0][0]))).toMatchObject({
      msg: 'request_failed',
      request_id: 'req-web-500',
    });
    expect(String(out.mock.calls[0][0])).not.toContain('secret.sqlite');

    out.mockClear();
    let caughtNF: unknown;
    try {
      notFound(new Error('EACCES: /private/path'), { requestId: 'req-nf-500' });
    } catch (e) {
      caughtNF = e;
    }
    expect(isHttpError(caughtNF)).toBe(true);
    expect((caughtNF as { status: number; body: { message: string } }).status).toBe(500);
    expect((caughtNF as { body: { message: string } }).body.message).toBe('internal server error');
    expect(JSON.parse(String(out.mock.calls[0][0]))).toMatchObject({
      msg: 'request_failed',
      request_id: 'req-nf-500',
    });
  });
});

describe('sanitizeFilename', () => {
  it('strips control characters, POSIX/Windows path components, and dot segments', () => {
    expect(sanitizeFilename('a\r\nb\x00c\x7f.txt')).toBe('abc.txt');
    expect(sanitizeFilename('..')).toBe('paste');
    expect(sanitizeFilename('.')).toBe('paste');
    expect(sanitizeFilename('/etc/..')).toBe('paste');
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFilename('dir/report "v1"\\x.pdf')).toBe('x.pdf');
    expect(sanitizeFilename('חשבונית-2026.pdf')).toBe('חשבונית-2026.pdf');
  });
});

describe('storage errors do not masquerade as 404', () => {
  it('serveAttachment returns 500 on unexpected DB errors', async () => {
    const a = newTestApp();
    const created = await call('POST', '/api/pastes', jsonInit({ content: 'hello' }, ALICE_U1));
    const { id } = await created.json();
    vi.spyOn(a.store, 'openAttachmentContent').mockImplementation(() => {
      throw new Error('SQLITE_BUSY: database is locked');
    });
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const res = await call('GET', `/${id}/files/a.txt`);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: 'internal server error' });
  });

  it('servePage returns 503 on blob read failure and 500 on DB lookup failure', async () => {
    const a = newTestApp();
    a.store.setLivePagesEnabled(true);
    const created = await call(
      'POST',
      '/api/pastes',
      jsonInit({ content: '<!doctype html><html><body>hi</body></html>', live: true }, ALICE_U1),
    );
    const { id } = await created.json();
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    const readSpy = vi.spyOn(a.store, 'readPasteHead').mockRejectedValueOnce(new Error('S3 timeout'));
    const res503 = await call('GET', `/${id}/page`);
    expect(res503.status).toBe(503);
    expect(await res503.json()).toMatchObject({ error: 'storage unavailable' });
    readSpy.mockRestore();

    vi.spyOn(a.store, 'getPaste').mockImplementationOnce(() => {
      throw new Error('SQLITE_IOERR');
    });
    const res500 = await call('GET', `/${id}/page`);
    expect(res500.status).toBe(500);
    expect(await res500.json()).toMatchObject({ error: 'internal server error' });
  });

  it('GET /api/pastes/{id}/rendered returns 503 on storage read failure', async () => {
    const a = newTestApp();
    const created = await call('POST', '/api/pastes', jsonInit({ content: '# hi', filename: 'a.md' }, ALICE_U1));
    const { id } = await created.json();
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(a.store, 'readPasteHead').mockRejectedValueOnce(new Error('S3 connection reset'));
    const res = await call('GET', `/api/pastes/${id}/rendered`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'storage unavailable' });
  });
});

describe('maxBody enforced after secret redaction expansion', () => {
  it('REST POST /api/pastes/{id}/files returns 413 when redaction expands attachment past maxBody', async () => {
    // "password=a1b2" (13 bytes) -> "password=[redacted]" (19 bytes, +6 bytes per secret).
    const a = newTestApp({ maxBody: 512, secretRedactionEnabled: true });
    const created = await call('POST', '/api/pastes', jsonInit({ content: 'host' }, ALICE_U1));
    const { id } = await created.json();
    // 60 lines = 840 raw bytes, redacted = 1200 bytes.
    const raw = Buffer.from('password=a1b2\n'.repeat(60));
    const mp = multipartBody([{ name: 'file', filename: 'secrets.txt', data: raw, contentType: 'text/plain' }]);
    a.config.maxBody = mp.body.length + 5;
    const res = await call('POST', `/api/pastes/${id}/files`, {
      body: mp.body,
      headers: { 'Content-Type': mp.contentType },
      identity: ALICE_U1,
    });
    expect(res.status).toBe(413);
  });

  it('MCP add_attachment and update_paste reject payloads that expand past maxBody after redaction', async () => {
    const a = newTestApp({ secretRedactionEnabled: true });
    const created = await call('POST', '/api/pastes', jsonInit({ content: 'host' }, ALICE_U1));
    const { id } = await created.json();
    const payload = 'password=a1b2\n'.repeat(40); // 560 bytes -> 800 bytes after redaction
    const rpcUpdate = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'update_paste', arguments: { id, content: payload } },
    });
    const mcpUpdate = new McpServer({
      store: a.store,
      publicUrl: 'http://test.local',
      maxBody: Buffer.byteLength(rpcUpdate) + 20, // < 800 bytes post-redaction
      issuer: '',
      secretRedactionEnabled: true,
    });
    const resUp = await mcpUpdate.handle(
      new Request('http://test.local/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: rpcUpdate }),
      ALICE_U1,
    );
    const outUp = await resUp.json();
    expect(outUp.result.isError).toBe(true);
    expect(outUp.result.content[0].text).toContain('body exceeds size limit');

    // For add_attachment, base64 expands by 4/3, so 200 lines of "password=a1b2\n" (2800 B raw -> 3736 B b64 -> 4000 B redacted)
    const bigPayload = 'password=a1b2\n'.repeat(200); // 2800 B raw, 4000 B redacted, 3736 B base64
    const rpcAttach = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'add_attachment',
        arguments: { paste_id: id, name: 'env.txt', content: Buffer.from(bigPayload).toString('base64') },
      },
    });
    const mcpAttach = new McpServer({
      store: a.store,
      publicUrl: 'http://test.local',
      maxBody: Buffer.byteLength(rpcAttach) + 20, // ~3900 B < 4000 B post-redaction!
      issuer: '',
      secretRedactionEnabled: true,
    });
    const resAt = await mcpAttach.handle(
      new Request('http://test.local/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: rpcAttach }),
      ALICE_U1,
    );
    const outAt = await resAt.json();
    expect(outAt.result.isError).toBe(true);
    expect(outAt.result.content[0].text).toContain('body exceeds size limit');
  });
});
