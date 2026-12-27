import { gunzipSync, brotliDecompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { compress, pickEncoding, refusesIdentity } from './compress';

const page = '<!doctype html><p>' + 'paste '.repeat(2000) + '</p>';
const req = (path = '/abc', ae = 'gzip, deflate, br', method = 'GET') => new Request(`http://paste.test${path}`, { method, headers: { 'accept-encoding': ae } });
const res = (body: string, headers: Record<string, string> = {}, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });

describe('compress (paste#25)', () => {
  it('negotiates br/gzip/identity honouring q-values, preferred tie-break, and q=0', () => {
    expect(pickEncoding('gzip, deflate, br')).toBe('br');
    expect(pickEncoding('gzip, deflate, br, zstd')).toBe('br');
    expect(pickEncoding('gzip;q=1.0, br;q=0.1')).toBe('gzip');
    expect(pickEncoding('identity;q=1, br;q=0.5, gzip;q=0.5')).toBeNull();
    expect(pickEncoding('gzip, br;q=0')).toBe('gzip');
    expect(pickEncoding('br, *;q=0')).toBe('br');
    expect(pickEncoding('identity')).toBeNull();
    expect(pickEncoding('*;q=0')).toBeNull();
    expect(pickEncoding(null)).toBeNull();
  });

  it('compresses a page and round-trips its bytes', async () => {
    const br = await compress(req(), res(page));
    expect(br.headers.get('content-encoding')).toBe('br');
    expect(br.headers.get('vary')).toMatch(/Accept-Encoding/);
    const b = Buffer.from(await br.arrayBuffer());
    expect(Number(br.headers.get('content-length'))).toBe(b.length);
    expect(brotliDecompressSync(b).toString()).toBe(page);
    const gz = await compress(req('/abc', 'gzip'), res(page));
    expect(gunzipSync(Buffer.from(await gz.arrayBuffer())).toString()).toBe(page);
  });

  it('weakens a strong ETag, since the bytes differ per encoding', async () => {
    const r = await compress(req(), res(page, { etag: '"abc"' }));
    expect(r.headers.get('etag')).toBe('W/"abc"');
  });

  it('leaves byte-serving, ranged, streamed, secret-bearing and tiny responses alone', async () => {
    const same = async (r: Request, s: Response) => expect((await compress(r, s)).headers.get('content-encoding')).toBeNull();
    await same(req('/abc/raw'), res(page, { 'content-type': 'text/plain', 'accept-ranges': 'bytes' }));
    await same(req('/abc/raw'), res(page, { 'content-type': 'text/plain', 'content-range': 'bytes 0-9/100' }, 206));
    await same(req('/mcp'), res(page, { 'content-type': 'text/event-stream' }));
    await same(req('/account/tokens'), res(page));
    await same(req('/agents/x'), res(page));
    await same(req('/abc'), res(page, { 'cache-control': 'no-store' }));
    await same(req('/abc'), res('<p>hi</p>'));
    await same(req('/abc', 'gzip', 'HEAD'), res(page));
    await same(req('/abc'), res('x'.repeat(5000), { 'content-type': 'image/png' }));
  });

  it('adds Vary even when the client takes no encoding', async () => {
    const r = await compress(req('/abc', 'identity'), res(page));
    expect(r.headers.get('content-encoding')).toBeNull();
    expect(r.headers.get('vary')).toMatch(/Accept-Encoding/);
    expect(await r.text()).toBe(page);
  });

  it('refusing identity gets a compressed body, even a small one (#29)', async () => {
    expect(refusesIdentity('gzip, identity;q=0')).toBe(true);
    expect(refusesIdentity('br, *;q=0')).toBe(true);
    expect(refusesIdentity('*;q=0')).toBe(true);
    expect(refusesIdentity('*;q=0, identity')).toBe(false);
    expect(refusesIdentity('gzip')).toBe(false);
    expect(refusesIdentity(null)).toBe(false);
    const small = await compress(req('/abc', 'gzip, identity;q=0'), res('<p>hi</p>'));
    expect(small.headers.get('content-encoding')).toBe('gzip');
    expect(gunzipSync(Buffer.from(await small.arrayBuffer())).toString()).toBe('<p>hi</p>');
  });

  it('with nothing acceptable to produce, sends identity rather than fail (#29 policy)', async () => {
    const none = await compress(req('/abc', 'br;q=0, gzip;q=0, identity;q=0'), res(page));
    expect(none.headers.get('content-encoding')).toBeNull();
    expect(await none.text()).toBe(page);
    // A secret page is never compressed to satisfy the header.
    const secret = await compress(req('/%61ccount', 'gzip, identity;q=0'), res(page), null);
    expect(secret.headers.get('content-encoding')).toBeNull();
  });

  it('matches secret pages on the resolved route and the decoded path (#28)', async () => {
    const same = async (path: string, routeId: string | null) => expect((await compress(req(path), res(page), routeId)).headers.get('content-encoding')).toBeNull();
    await same('/%61ccount', null);
    await same('/%61gents/x', null);
    await same('/whatever', '/account/tokens');
  });
});
