// paste#21: the blob-serve routes on both storage backends -- whole bodies,
// HTTP Range (206 / 416), ETag and Cache-Control kept, the password gate
// (paste#13) still in front of every byte -- and the write paths that put
// upload bytes in the object store.
import { describe, expect, it } from 'vitest';
import { ALICE_U1, call, callPipeline, ident, json, jsonInit, multipartBody, newTestApp } from '../../../../test/helpers';
import { MemoryObjectStore, pasteObjectKey, type ObjectStore } from '#lib/server/storage/index.ts';
import { McpServer } from '#lib/server/mcp/server.ts';
import { fresh } from 'fresh';
import { decideRange } from './range';
import { isPassiveContent } from './raw';
import type { PasteResp } from './api';

describe('If-None-Match freshness via fresh (paste#82)', () => {
  const isFresh = (inm: string | null, etag: string) =>
    fresh({ 'if-none-match': inm }, { getHeader: (k) => (k === 'etag' ? etag : undefined) });

  it('compares weakly, over multi-tag lists, handles quoted commas, and takes *', () => {
    expect(isFresh('"a"', '"a"')).toBe(true);
    expect(isFresh('W/"a"', '"a"')).toBe(true);
    expect(isFresh('"b", "a"', '"a"')).toBe(true);
    expect(isFresh('"x,y", "a,b"', '"a,b"')).toBe(true);
    expect(isFresh('*', '"a"')).toBe(true);
    expect(isFresh('"b"', '"a"')).toBe(false);
    expect(isFresh(null, '"a"')).toBe(false);
  });
});

describe('isPassiveContent', () => {
  it.each(['image/png', 'IMAGE/JPEG', 'image/vnd.microsoft.icon', 'video/mp4', ' video/webm; codecs="vp9" ', 'audio/ogg', 'application/pdf', 'application/pdf; note="text/html"'])(
    '%s needs no sandbox', (t) => expect(isPassiveContent(t)).toBe(true));
  it.each(['text/html', 'TEXT/HTML; charset=utf-8', 'text/html, text/html', 'text/html foo', 'text/html(x', 'text/xsl', 'text/xml', 'application/xml', 'application/xhtml+xml',
    'image/svg+xml', 'image/x+xml', 'image/png, text/html', 'text/html, application/pdf', 'video/mp4 text/html', 'multipart/x-mixed-replace; boundary=b',
    'text/plain', 'application/octet-stream', 'application/json', ''])(
    '%s is sandboxed', (t) => expect(isPassiveContent(t)).toBe(false));
});

describe('decideRange', () => {
  const size = 10;
  it.each([
    [null, { kind: 'full' }],
    ['bytes=0-3', { kind: 'partial', range: { start: 0, end: 3 } }],
    ['BYTES=0-3', { kind: 'partial', range: { start: 0, end: 3 } }],
    ['bytes=4-', { kind: 'partial', range: { start: 4, end: 9 } }],
    ['bytes=-3', { kind: 'partial', range: { start: 7, end: 9 } }],
    ['bytes=-30', { kind: 'partial', range: { start: 0, end: 9 } }],
    ['bytes=5-100', { kind: 'partial', range: { start: 5, end: 9 } }],
    ['bytes=9-9', { kind: 'partial', range: { start: 9, end: 9 } }],
    ['bytes=10-', { kind: 'unsatisfiable' }],
    ['bytes=10-12', { kind: 'unsatisfiable' }],
    ['bytes=99999999999999999999-', { kind: 'unsatisfiable' }],
    ['bytes=-0', { kind: 'unsatisfiable' }],
    ['bytes=0 - 10', { kind: 'full' }], // whitespace around '-': malformed per RFC 9110
    ['bytes=5-2', { kind: 'full' }], // invalid: ignored
    ['bytes=0-1,4-5', { kind: 'full' }], // multi-range: whole body
    ['items=0-1', { kind: 'full' }],
    ['bytes=x-1', { kind: 'full' }],
    ['bytes=-', { kind: 'full' }],
  ] as const)('%s', (header, want) => {
    expect(decideRange(header, size)).toEqual(want);
  });
  it('handles case-insensitive units and suffix ranges on larger bodies (paste#81)', () => {
    expect(decideRange('BYTES=0-99', 1000)).toEqual({ kind: 'partial', range: { start: 0, end: 99 } });
    expect(decideRange('bytes=-500', 1000)).toEqual({ kind: 'partial', range: { start: 500, end: 999 } });
  });
  it('an empty body satisfies no range', () => {
    expect(decideRange('bytes=0-', 0)).toEqual({ kind: 'unsatisfiable' });
    expect(decideRange('bytes=-1', 0)).toEqual({ kind: 'unsatisfiable' });
  });
  it('If-Range: only a matching ETag keeps the range', () => {
    expect(decideRange('bytes=0-1', 10, '"abc"', '"abc"').kind).toBe('partial');
    expect(decideRange('bytes=0-1', 10, '"old"', '"abc"').kind).toBe('full');
    expect(decideRange('bytes=0-1', 10, 'Wed, 21 Oct 2015 07:28:00 GMT', '"abc"').kind).toBe('full');
    expect(decideRange('bytes=0-1', 10, '"abc"', '').kind).toBe('full');
  });
});

const VIDEO = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));

async function uploadVideo(): Promise<PasteResp> {
  const { body, contentType } = multipartBody([{ name: 'file', filename: 'clip.mp4', data: VIDEO, contentType: 'video/mp4' }]);
  const res = await call('POST', '/api/pastes', { body, headers: { 'Content-Type': contentType }, identity: ALICE_U1 });
  expect(res.status, await res.clone().text()).toBe(201);
  return json<PasteResp>(res);
}

async function addAttachment(id: string, name: string, data: Buffer): Promise<void> {
  const { body, contentType } = multipartBody([{ name: 'file', filename: name, data, contentType: 'video/mp4' }]);
  const res = await call('POST', `/api/pastes/${id}/files`, { body, headers: { 'Content-Type': contentType }, identity: ALICE_U1 });
  expect(res.status, await res.clone().text()).toBe(201);
}

const backends: [string, () => ObjectStore | null][] = [
  ['data directory', () => null],
  ['object store', () => new MemoryObjectStore()],
];

describe.each(backends)('serving on the %s', (_name, objects) => {
  it('active content is sandboxed on every route that answers it (paste#44)', async () => {
    newTestApp({}, { objects: objects() });
    const SANDBOX = 'sandbox allow-scripts';
    const page = Buffer.from('<!doctype html><script>fetch("/api/pastes")</script>');
    const up = multipartBody([{ name: 'file', filename: 'page.html', data: page, contentType: 'text/html' }]);
    const res = await call('POST', '/api/pastes', { body: up.body, headers: { 'Content-Type': up.contentType }, identity: ALICE_U1 });
    expect(res.status, await res.clone().text()).toBe(201);
    const { id } = await json<PasteResp>(res);
    const svg = multipartBody([{ name: 'file', filename: 'a.svg', data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), contentType: 'image/svg+xml' }]);
    expect((await call('POST', `/api/pastes/${id}/files`, { body: svg.body, headers: { 'Content-Type': svg.contentType }, identity: ALICE_U1 })).status).toBe(201);

    for (const path of [`/${id}/raw`, `/${id}/files/a.svg/raw`]) {
      const policy = path === `/${id}/raw` ? 'sandbox' : SANDBOX;
      const full = await call('GET', path);
      expect(full.status).toBe(200);
      expect(full.headers.get('content-security-policy')).toBe(policy);
      // A copy cached before the sandbox existed is refreshed by the 304.
      const etag = full.headers.get('etag')!;
      const same = await call('GET', path, { headers: { 'If-None-Match': etag } });
      expect(same.status).toBe(304);
      expect(same.headers.get('content-security-policy')).toBe(policy);
      const part = await call('GET', path, { headers: { Range: 'bytes=0-3' } });
      expect(part.status).toBe(206);
      expect(part.headers.get('content-security-policy')).toBe(policy);
      expect((await call('HEAD', path)).headers.get('content-security-policy')).toBe(policy);
    }

    // Media stays out of the sandbox, 304s included.
    const v = await uploadVideo();
    const plain = await call('GET', `/${v.id}/raw`);
    expect(plain.headers.get('content-security-policy')).toBeNull();
    const again = await call('GET', `/${v.id}/raw`, { headers: { 'If-None-Match': plain.headers.get('etag')! } });
    expect(again.status).toBe(304);
    expect(again.headers.get('content-security-policy')).toBeNull();
  });

  it('raw: whole body, a range, a suffix range, and 416', async () => {
    const a = newTestApp({}, { objects: objects() });
    const p = await uploadVideo();
    expect(a.store.getPaste(p.id).storage).toBe(a.store.objects ? 's3' : 'fs');

    const full = await call('GET', `/${p.id}/raw`);
    expect(full.status).toBe(200);
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(full.headers.get('content-length')).toBe('1000');
    expect(Buffer.from(await full.arrayBuffer()).equals(VIDEO)).toBe(true);

    const part = await call('GET', `/${p.id}/raw`, { headers: { Range: 'bytes=100-199' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 100-199/1000');
    expect(part.headers.get('content-length')).toBe('100');
    expect(part.headers.get('content-type')).toBe('video/mp4');
    expect(Buffer.from(await part.arrayBuffer()).equals(VIDEO.subarray(100, 200))).toBe(true);

    const tail = await call('GET', `/${p.id}/dl`, { headers: { Range: 'bytes=-10' } });
    expect(tail.status).toBe(206);
    expect(tail.headers.get('content-range')).toBe('bytes 990-999/1000');
    expect(tail.headers.get('content-disposition')).toContain('attachment');
    expect(Buffer.from(await tail.arrayBuffer()).equals(VIDEO.subarray(990))).toBe(true);

    const bad = await call('GET', `/${p.id}/raw`, { headers: { Range: 'bytes=1000-' } });
    expect(bad.status).toBe(416);
    expect(bad.headers.get('content-range')).toBe('bytes */1000');
    expect((await bad.arrayBuffer()).byteLength).toBe(0);

    // paste#81: huge out-of-bounds offset is 416, whitespace around '-' is ignored (200),
    // uppercase BYTES and suffix -500 are 206.
    const huge = await call('GET', `/${p.id}/raw`, { headers: { Range: 'bytes=99999999999999999999-' } });
    expect(huge.status).toBe(416);
    expect(huge.headers.get('content-range')).toBe('bytes */1000');

    const spaced = await call('GET', `/${p.id}/raw`, { headers: { Range: 'bytes=0 - 10' } });
    expect(spaced.status).toBe(200);
    expect(spaced.headers.get('content-length')).toBe('1000');

    const upper = await call('GET', `/${p.id}/raw`, { headers: { Range: 'BYTES=0-99' } });
    expect(upper.status).toBe(206);
    expect(upper.headers.get('content-range')).toBe('bytes 0-99/1000');
    expect((await upper.arrayBuffer()).byteLength).toBe(100);

    const suffix = await call('GET', `/${p.id}/raw`, { headers: { Range: 'bytes=-500' } });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get('content-range')).toBe('bytes 500-999/1000');
    expect((await suffix.arrayBuffer()).byteLength).toBe(500);
  });

  it('dl emits RFC 8187 filename* for non-ASCII names and strips path traversal (paste#81)', async () => {
    newTestApp({}, { objects: objects() });
    const hebrew = await json<PasteResp>(
      await call(
        'POST',
        '/api/pastes',
        jsonInit({ type: 'text', content: 'invoice', filename: 'חשבונית-2026.pdf' }, ALICE_U1),
      ),
    );
    const dlHeb = await call('GET', `/${hebrew.id}/dl`);
    expect(dlHeb.status).toBe(200);
    const cdHeb = dlHeb.headers.get('content-disposition') ?? '';
    expect(cdHeb).toContain('attachment;');
    expect(cdHeb).toMatch(/filename="[^"]+-2026\.pdf"/);
    expect(cdHeb).toContain("filename*=UTF-8''%D7%97%D7%A9%D7%91%D7%95%D7%A0%D7%99%D7%AA-2026.pdf");

    const trav = await json<PasteResp>(
      await call(
        'POST',
        '/api/pastes',
        jsonInit({ type: 'text', content: 'root', filename: '../../etc/passwd' }, ALICE_U1),
      ),
    );
    const dlTrav = await call('GET', `/${trav.id}/dl`);
    expect(dlTrav.status).toBe(200);
    expect(dlTrav.headers.get('content-disposition')).toBe('attachment; filename=passwd');
  });

  it('attachment: range with ETag and Cache-Control kept, If-Range honoured, 416', async () => {
    const a = newTestApp({}, { objects: objects() });
    const res = await call('POST', '/api/pastes', jsonInit({ type: 'text', content: '![](attachment://clip.mp4)', filename: 'r.md' }, ALICE_U1));
    const p = await json<PasteResp>(res);
    await addAttachment(p.id, 'clip.mp4', VIDEO);
    const row = a.store.getAttachment(p.id, 'clip.mp4');
    expect(row.storage).toBe(a.store.objects ? 's3' : 'fs');
    // Text bodies follow the selected backend too.
    expect(a.store.getPaste(p.id).storage).toBe(a.store.objects ? 's3' : 'fs');

    for (const route of [`/${p.id}/files/clip.mp4`, `/${p.id}/files/clip.mp4/raw`, `/${p.id}/files/clip.mp4/dl`]) {
      const part = await call('GET', route, { headers: { Range: 'bytes=0-9' } });
      expect(part.status, route).toBe(206);
      expect(part.headers.get('etag')).toBe(`"${row.sha256}"`);
      expect(part.headers.get('cache-control')).toBe('private, max-age=3600');
      expect(part.headers.get('content-range')).toBe('bytes 0-9/1000');
      expect(Buffer.from(await part.arrayBuffer()).equals(VIDEO.subarray(0, 10))).toBe(true);
    }
    const same = await call('GET', `/${p.id}/files/clip.mp4`, { headers: { Range: 'bytes=0-9', 'If-Range': `"${row.sha256}"` } });
    expect(same.status).toBe(206);
    const stale = await call('GET', `/${p.id}/files/clip.mp4`, { headers: { Range: 'bytes=0-9', 'If-Range': '"old"' } });
    expect(stale.status).toBe(200);
    expect((await stale.arrayBuffer()).byteLength).toBe(1000);
    const bad = await call('GET', `/${p.id}/files/clip.mp4`, { headers: { Range: 'bytes=5000-6000' } });
    expect(bad.status).toBe(416);
    expect(bad.headers.get('content-range')).toBe('bytes */1000');
  });

  it('HEAD answers as GET would, through the pipeline, without opening the bytes (paste#11)', async () => {
    const a = newTestApp({}, { objects: objects() });
    const p = await uploadVideo();
    await addAttachment(p.id, 'clip.mp4', VIDEO);
    const mem = a.store.objects as MemoryObjectStore | null;
    const routes = [`/${p.id}/raw`, `/${p.id}/dl`, `/${p.id}/files/clip.mp4`, `/${p.id}/files/clip.mp4/raw`, `/${p.id}/files/clip.mp4/dl`];
    for (const route of routes) {
      for (const headers of [{}, { Range: 'bytes=10-19' }] as Record<string, string>[]) {
        const get = await callPipeline('GET', route, { headers });
        await get.arrayBuffer();
        const before = mem?.calls.length ?? 0;
        const head = await callPipeline('HEAD', route, { headers });
        expect(head.status, route).toBe(get.status);
        for (const h of ['content-type', 'content-length', 'content-range', 'content-disposition', 'etag', 'cache-control', 'accept-ranges']) {
          expect(head.headers.get(h), `${route} ${h}`).toBe(get.headers.get(h));
        }
        expect((await head.arrayBuffer()).byteLength).toBe(0);
        expect(mem?.calls.slice(before).filter((c) => c.startsWith('get ')) ?? []).toEqual([]);
      }
    }
    // Unknown ids stay 404; other methods name both.
    expect((await callPipeline('HEAD', '/nosuchid/raw')).status).toBe(404);
    const post = await callPipeline('POST', `/${p.id}/raw`);
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, HEAD');
  });

  it('HEAD keeps every gate: private is 404, a password is 401', async () => {
    newTestApp({}, { objects: objects() });
    const priv = await json<PasteResp>(await call('POST', '/api/pastes', jsonInit({ type: 'text', content: 'secret', visibility: 'private' }, ALICE_U1)));
    expect((await callPipeline('HEAD', `/${priv.id}/raw`)).status).toBe(404);
    const locked = await json<PasteResp>(await call('POST', '/api/pastes', jsonInit({ type: 'text', content: 'x', password: 'pw-123456' }, ALICE_U1)));
    await addAttachment(locked.id, 'clip.mp4', VIDEO);
    for (const route of [`/${locked.id}/raw`, `/${locked.id}/files/clip.mp4`]) {
      const r = await callPipeline('HEAD', route);
      expect(r.status, route).toBe(401);
      expect(r.headers.get('content-length')).not.toBe('1000');
    }
  });

  it('a password-protected paste attachment is still gated, range or not', async () => {
    newTestApp({}, { objects: objects() });
    const res = await call('POST', '/api/pastes', jsonInit({ type: 'text', content: 'x', filename: 'r.md', password: 'pw-123456' }, ALICE_U1));
    const p = await json<PasteResp>(res);
    await addAttachment(p.id, 'clip.mp4', VIDEO);
    for (const route of [`/${p.id}/files/clip.mp4`, `/${p.id}/files/clip.mp4/dl`]) {
      const locked = await call('GET', route, { headers: { Range: 'bytes=0-9' } });
      expect(locked.status, route).toBe(401);
      const body = Buffer.from(await locked.arrayBuffer());
      expect(body.includes(VIDEO.subarray(0, 10))).toBe(false);
    }
    const open = await call('GET', `/${p.id}/files/clip.mp4`, { headers: { Range: 'bytes=0-9', 'X-Paste-Password': 'pw-123456' } });
    expect(open.status).toBe(206);
    expect(Buffer.from(await open.arrayBuffer()).equals(VIDEO.subarray(0, 10))).toBe(true);
  });

  it('conditional GET (paste#26): 304 for a matching ETag, after the same checks', async () => {
    newTestApp({}, { objects: objects() });
    // Raw: an ETag naming the version, revalidated on every view.
    const p = await uploadVideo();
    const full = await call('GET', `/${p.id}/raw`);
    const etag = full.headers.get('etag')!;
    expect(etag).toMatch(/^"[^"]+"$/);
    expect(full.headers.get('cache-control')).toBe('private, no-cache');
    const again = await call('GET', `/${p.id}/raw`, { headers: { 'If-None-Match': etag } });
    expect(again.status).toBe(304);
    expect(again.headers.get('etag')).toBe(etag);
    expect((await again.arrayBuffer()).byteLength).toBe(0);
    expect((await call('GET', `/${p.id}/raw`, { headers: { 'If-None-Match': `"other", W/${etag}` } })).status).toBe(304);
    expect((await call('GET', `/${p.id}/raw`, { headers: { 'If-None-Match': '"other"' } })).status).toBe(200);
    // RFC 9110 §13.2.2: If-None-Match is evaluated before Range (paste#82).
    const inmRange = (inm: string) =>
      call('GET', `/${p.id}/raw`, { headers: { 'If-None-Match': inm, Range: 'bytes=0-9' } });
    expect((await inmRange(etag)).status).toBe(304);
    expect((await inmRange(`W/${etag}`)).status).toBe(304);
    expect((await inmRange(`"other", ${etag}`)).status).toBe(304);
    expect((await inmRange('*')).status).toBe(304);
    expect((await inmRange('"other"')).status).toBe(206);

    // An edit changes the ETag: the old one gets the new bytes.
    const t = await json<PasteResp>(await call('POST', '/api/pastes', jsonInit({ type: 'text', content: 'first', filename: 'a.txt' }, ALICE_U1)));
    const t1 = (await call('GET', `/${t.id}/raw`)).headers.get('etag')!;
    expect((await call('PATCH', `/api/pastes/${t.id}`, jsonInit({ content: 'second' }, ALICE_U1))).status).toBe(200);
    const edited = await call('GET', `/${t.id}/raw`, { headers: { 'If-None-Match': t1 } });
    expect(edited.status).toBe(200);
    expect(await edited.text()).toBe('second');

    // Attachment: its SHA-256.
    await addAttachment(t.id, 'clip.mp4', VIDEO);
    const att = await call('GET', `/${t.id}/files/clip.mp4`);
    const aEtag = att.headers.get('etag')!;
    const cached = await call('GET', `/${t.id}/files/clip.mp4`, { headers: { 'If-None-Match': aEtag } });
    expect(cached.status).toBe(304);
    expect(cached.headers.get('cache-control')).toBe('private, max-age=3600');

    // Access first: a matching ETag never turns a 404 or a 401 into a 304.
    const priv = await json<PasteResp>(await call('POST', '/api/pastes', jsonInit({ type: 'text', content: 'mine', filename: 'p.txt', visibility: 'private' }, ALICE_U1)));
    const pEtag = (await call('GET', `/${priv.id}/raw`, { identity: ALICE_U1 })).headers.get('etag')!;
    expect((await call('GET', `/${priv.id}/raw`, { headers: { 'If-None-Match': pEtag }, identity: ident('u-bob', 'bob') })).status).toBe(404);
    const locked = await json<PasteResp>(await call('POST', '/api/pastes', jsonInit({ type: 'text', content: 'x', filename: 'r.md', password: 'pw-123456' }, ALICE_U1)));
    await addAttachment(locked.id, 'clip.mp4', VIDEO);
    const lEtag = (await call('GET', `/${locked.id}/files/clip.mp4`, { headers: { 'X-Paste-Password': 'pw-123456' } })).headers.get('etag')!;
    expect((await call('GET', `/${locked.id}/files/clip.mp4`, { headers: { 'If-None-Match': lEtag } })).status).toBe(401);
  });

  it('delete through the API removes the bytes after the row', async () => {
    const a = newTestApp({}, { objects: objects() });
    const p = await uploadVideo();
    await addAttachment(p.id, 'clip.mp4', VIDEO);
    const del = await call('DELETE', `/api/pastes/${p.id}`, { identity: ALICE_U1 });
    expect(del.status).toBe(204);
    expect((await call('GET', `/${p.id}/raw`)).status).toBe(404);
    if (a.store.objects) expect((a.store.objects as MemoryObjectStore).objects.size).toBe(0);
  });
});

describe('object store failures through the API', () => {
  it('a failed PutObject is a 500 and leaves no paste behind', async () => {
    const mem = new MemoryObjectStore();
    const a = newTestApp({}, { objects: mem });
    mem.failPut = () => new Error('InternalError');
    const { body, contentType } = multipartBody([{ name: 'file', filename: 'clip.mp4', data: VIDEO, contentType: 'video/mp4' }]);
    const res = await call('POST', '/api/pastes', { body, headers: { 'Content-Type': contentType }, identity: ALICE_U1 });
    expect(res.status).toBe(500);
    expect(a.store.listPastes({})).toEqual([]);
  });

  it('an unreachable object store is a 503 on read, with nothing about it in the body', async () => {
    const mem = new MemoryObjectStore();
    newTestApp({}, { objects: mem });
    const p = await uploadVideo();
    mem.failGet = () => new Error('connect ECONNREFUSED s3.internal:443');
    const res = await call('GET', `/${p.id}/raw`, { headers: { Range: 'bytes=0-1' } });
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain('s3.internal');
  });

  it('MCP uploads and attachments land in the object store', async () => {
    const mem = new MemoryObjectStore();
    const a = newTestApp({}, { objects: mem });
    const mcp = new McpServer({ store: a.store, publicUrl: 'http://test.local', maxBody: 10 << 20, issuer: 'https://gitlab.example.com' });
    const rpc = async (name: string, args: unknown) => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      const res = await mcp.handle(new Request('http://test.local/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }), ALICE_U1);
      return JSON.parse(await res.text());
    };
    const up = await rpc('upload_image', { content: Buffer.from('\x89PNG\r\n\x1a\nxxxx').toString('base64'), filename: 'a.png' });
    const id = up.result.structuredContent.id as string;
    const row = a.store.getPaste(id);
    expect(row.storage).toBe('s3');
    expect(mem.objects.has(pasteObjectKey(id, row.blobRef))).toBe(true);
    const att = await rpc('add_attachment', { paste_id: id, name: 'b.txt', content: Buffer.from('B').toString('base64') });
    expect(att.result.isError ?? false, JSON.stringify(att)).toBe(false);
    expect(a.store.getAttachment(id, 'b.txt').storage).toBe('s3');
    const del = await rpc('delete_paste', { id });
    expect(del.result.isError ?? false).toBe(false);
    expect(mem.objects.size).toBe(0);
  });
});
