// paste#21: the S3 backend over the real protocol, against s3rver (an
// S3-compatible server from npm, in process, no network or docker). Proves
// the SDK wiring the in-memory fake cannot: signing, path-style addressing,
// Range on GetObject, 404 mapping, and the app, the migration and the
// restore verifier end to end over HTTP.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import S3rver from 's3rver';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ALICE_U1, call, json, jsonInit, multipartBody, newTestApp } from '../../../../test/helpers';
import { runAdmin } from '../admin-cli';
import type { PasteResp } from '../api/api';
import { runVerifyRestore } from '../verify-cli';
import { NotFoundError } from './types';
import { readAllStream } from './objects';
import { S3ObjectStore, type S3Options } from './s3';
import { Store } from './store';

let server: S3rver;
let dir: string;
let opts: S3Options;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-s3rver-'));
  server = new S3rver({ port: 0, address: '127.0.0.1', silent: true, directory: dir });
  const { port } = await server.run();
  opts = {
    endpoint: `http://127.0.0.1:${port}`, region: 'us-east-1', bucket: 'paste-test',
    accessKeyId: 'S3RVER', secretAccessKey: 'S3RVER', forcePathStyle: true,
  };
  const c = new S3Client({ endpoint: opts.endpoint, region: opts.region, forcePathStyle: true, credentials: { accessKeyId: 'S3RVER', secretAccessKey: 'S3RVER' } });
  await c.send(new CreateBucketCommand({ Bucket: opts.bucket }));
  c.destroy();
});

afterAll(async () => {
  await server?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function tmpFile(content: string | Buffer): string {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'paste-s3src-')), 'f');
  fs.writeFileSync(p, content);
  return p;
}

const md5 = (b: Buffer) => createHash('md5').update(b).digest('base64');

describe('S3ObjectStore over the S3 protocol (s3rver)', () => {
  it('round-trips UTF-8 Markdown across the stream buffer boundary through REST and MCP', async () => {
    // String length differs from byte length; exceed ReadStream's 64 KiB
    // buffer and exercise both buffered JSON and streamed multipart staging.
    const a = newTestApp({}, { objects: new S3ObjectStore(opts) });
    for (const repeats of [1, 4096, 65536]) {
      const content = '# Report\n\ncafé שלום 日本語 🪣 —\n'.repeat(repeats);
      const body = Buffer.from(content);
      expect(body.length).toBeGreaterThan(content.length);
      const mp = multipartBody([{ name: 'file', filename: 'report.md', data: body, contentType: 'text/markdown' }]);
      const replies = [
        await call('POST', '/api/pastes', jsonInit({ content, filename: 'report.md' }, ALICE_U1)),
        await call('POST', '/api/pastes', { body, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, identity: ALICE_U1 }),
        await call('POST', '/api/pastes', { body: mp.body, headers: { 'Content-Type': mp.contentType }, identity: ALICE_U1 }),
      ];
      for (const reply of replies) {
        expect(reply.status, await reply.clone().text()).toBe(201);
        const p = await reply.json();
        expect(p.size).toBe(body.length);
        expect(a.store.getPaste(p.id).storage).toBe('s3');
        expect(await (await call('GET', `/${p.id}/raw`)).text()).toBe(content);
      }
      const rpc = await call('POST', '/mcp', jsonInit({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'upload_text', arguments: { content, filename: 'report.md' } } }, ALICE_U1));
      const result = (await rpc.json()).result;
      expect(result.isError, JSON.stringify(result)).toBeUndefined();
      expect(result.structuredContent.size).toBe(body.length);
      expect(await (await call('GET', `/${result.structuredContent.id}/raw`)).text()).toBe(content);
    }
  }, 20_000); // ~2 s alone; past 5 s on a loaded CI runner (paste#61, job 432225)

  it('put, head, get whole and by range, 404s, idempotent delete', async () => {
    const s3 = new S3ObjectStore(opts);
    const body = Buffer.from('0123456789');
    await s3.put('attachments/x/a.bin.0123', tmpFile(body), body.length, md5(body));
    expect(await s3.head('attachments/x/a.bin.0123')).toEqual({ size: 10 });
    expect((await readAllStream(await s3.get('attachments/x/a.bin.0123'))).toString()).toBe('0123456789');
    expect((await readAllStream(await s3.get('attachments/x/a.bin.0123', { start: 3, end: 6 }))).toString()).toBe('3456');
    expect(await s3.head('attachments/x/nope')).toBeNull();
    await expect(s3.get('attachments/x/nope')).rejects.toBeInstanceOf(NotFoundError);
    await s3.delete('attachments/x/a.bin.0123');
    await s3.delete('attachments/x/a.bin.0123');
    expect(await s3.head('attachments/x/a.bin.0123')).toBeNull();
  });

  it('a put the store refuses rejects rather than pretending (no such bucket)', async () => {
    // s3rver does not check signatures, so a refusal is provoked this way.
    const s3 = new S3ObjectStore({ ...opts, bucket: 'no-such-bucket' });
    const body = Buffer.from('x');
    await expect(s3.put('pastes/x/x', tmpFile(body), 1, md5(body))).rejects.toThrow();
  });

  it('the app: upload, Range, 416, delete, all through the bucket', async () => {
    const s3 = new S3ObjectStore(opts);
    const a = newTestApp({}, { objects: s3 });
    const video = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 256));
    let mp = multipartBody([{ name: 'file', filename: 'v.mp4', data: video, contentType: 'video/mp4' }]);
    const p = await json<PasteResp>(await call('POST', '/api/pastes', { body: mp.body, headers: { 'Content-Type': mp.contentType }, identity: ALICE_U1 }));
    const row = a.store.getPaste(p.id);
    expect(row.storage).toBe('s3');
    expect(await s3.head(`pastes/${p.id}/${row.blobRef}`)).toEqual({ size: 4096 });

    const part = await call('GET', `/${p.id}/raw`, { headers: { Range: 'bytes=1000-1999' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 1000-1999/4096');
    expect(Buffer.from(await part.arrayBuffer()).equals(video.subarray(1000, 2000))).toBe(true);
    expect((await call('GET', `/${p.id}/raw`, { headers: { Range: 'bytes=4096-' } })).status).toBe(416);

    const host = await json<PasteResp>(await call('POST', '/api/pastes', jsonInit({ type: 'text', content: 'x', filename: 'h.md' }, ALICE_U1)));
    mp = multipartBody([{ name: 'file', filename: 'v.mp4', data: video, contentType: 'video/mp4' }]);
    expect((await call('POST', `/api/pastes/${host.id}/files`, { body: mp.body, headers: { 'Content-Type': mp.contentType }, identity: ALICE_U1 })).status).toBe(201);
    const att = a.store.getAttachment(host.id, 'v.mp4');
    const full = await call('GET', `/${host.id}/files/v.mp4`);
    expect(full.headers.get('etag')).toBe(`"${att.sha256}"`);
    expect(Buffer.from(await full.arrayBuffer()).equals(video)).toBe(true);

    expect((await call('DELETE', `/api/pastes/${p.id}`, { identity: ALICE_U1 })).status).toBe(204);
    expect((await call('DELETE', `/api/pastes/${host.id}/files/v.mp4`, { identity: ALICE_U1 })).status).toBe(204);
    expect(await s3.head(`pastes/${p.id}/${row.blobRef}`)).toBeNull();
    expect(await s3.head(`attachments/${host.id}/${att.blobRef}`)).toBeNull();
  });

  it('migrate-objects and verify-restore against the bucket, configured from the environment', async () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-s3mig-'));
    try {
      const st = Store.open(data);
      const w = st.putBlob('mig00001', 'IMAGE-BYTES');
      st.createPaste({ id: 'mig00001', kind: 'image', size: w.size, blobRef: w.ref, visibility: 'unlisted' });
      st.addAttachment('mig00001', 'a.txt', 'text/plain', 'attached');
      st.close();
      const env = {
        OBJECT_STORE: 's3', S3_ENDPOINT: opts.endpoint, S3_REGION: opts.region, S3_BUCKET: opts.bucket,
        S3_ACCESS_KEY_ID: 'S3RVER', S3_SECRET_ACCESS_KEY: 'S3RVER', S3_FORCE_PATH_STYLE: 'true',
      };
      let out = '';
      const io = { stdout: { write: (s: string) => void (out += s) }, stderr: { write: (s: string) => void (out += s) }, env };
      expect(await runAdmin(['migrate-objects', '--data-dir', data, '--apply', '--remove-local'], io), out).toBe(0);
      expect(out).toContain('migrated 2 of 2 row(s)');
      expect(out).toContain('removed 2 of 2 local cop(ies)');

      out = '';
      expect(await runVerifyRestore([data], io), out).toBe(0);
      expect(out).toMatch(/object store rows +2 \(2 checked in s3 http:\/\/127\.0\.0\.1:\d+ bucket paste-test\)/);
      expect(out).toMatch(/unreferenced blobs +0/);
    } finally {
      fs.rmSync(data, { recursive: true, force: true });
    }
  });

  it('aborts hanging metadata calls once metadataTimeoutMs elapses', async () => {
    const sockets = new Set<import('node:net').Socket>();
    const blackhole = http.createServer((_req, _res) => {
      // Intentionally never respond so the client timeout must fire.
    });
    blackhole.on('connection', (s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    });
    await new Promise<void>((r) => blackhole.listen(0, '127.0.0.1', r));
    const { port } = blackhole.address() as { port: number };
    try {
      const s3 = new S3ObjectStore({
        ...opts,
        endpoint: `http://127.0.0.1:${port}`,
        metadataTimeoutMs: 150,
        socketTimeoutMs: 150,
        connectionTimeoutMs: 150,
      });
      await expect(s3.head('pastes/x/hanging')).rejects.toThrow();
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => blackhole.close(() => r()));
    }
  });

  it('versions() throws instead of looping infinitely when IsTruncated does not advance markers', async () => {
    const stuckXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
      '<Name>paste-test</Name>',
      '<Prefix>pastes/k/k.1</Prefix>',
      '<IsTruncated>true</IsTruncated>',
      '<NextKeyMarker>pastes/k/k.1</NextKeyMarker>',
      '<NextVersionIdMarker>v1</NextVersionIdMarker>',
      '<Version><Key>pastes/k/k.1</Key><VersionId>v1</VersionId><Size>4</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified></Version>',
      '</ListVersionsResult>',
    ].join('');
    let calls = 0;
    const mockS3 = http.createServer((_req, res) => {
      calls++;
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(stuckXml);
    });
    await new Promise<void>((r) => mockS3.listen(0, '127.0.0.1', r));
    const { port } = mockS3.address() as { port: number };
    try {
      const s3 = new S3ObjectStore({ ...opts, endpoint: `http://127.0.0.1:${port}` });
      await expect(s3.versions('pastes/k/k.1')).rejects.toThrow('s3 version listing did not advance');
      expect(calls).toBe(2);
    } finally {
      await new Promise<void>((r) => mockS3.close(() => r()));
    }
  });
});
