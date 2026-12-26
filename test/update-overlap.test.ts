// Synthetic, in-process HTTP regressions for stale PATCH / MCP row snapshots.
// Uses test/helpers.ts's app, identity and route rig. No external server is used.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import S3rver from 's3rver';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { update, type PasteResp } from '../src/lib/server/api/api';
import { S3ObjectStore, type S3Options } from '../src/lib/server/storage/s3';
import { ALICE_U1, call, json, jsonInit, newTestApp } from './helpers';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

// ReqInit in helpers.ts accepts buffered bodies only. Use the same ApiEvent
// shape here with a real streaming Request, invoking the handler used by PATCH.
// highWaterMark=0 means pull signals an actual handler read, never prefetch.
function slowPatch(id: string, payload: Record<string, string>) {
  const reading = deferred();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let finished = false;
  const body = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
    pull() { reading.resolve(); },
  }, { highWaterMark: 0 });
  const request = new Request(`http://test.local/api/pastes/${id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
  const response = update({
    request, url: new URL(request.url), params: { id },
    locals: { identity: ALICE_U1, requestId: 'synthetic-overlap' },
  });
  return {
    reading: reading.promise,
    response,
    finish() {
      if (finished) return;
      finished = true;
      controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
      controller.close();
    },
  };
}

const OLD = 'synthetic original body';
const NEW = 'synthetic replacement body with different length';

describe.each(['fs', 's3'] as const)('%s stale update regressions', (backend) => {
  let server: S3rver | undefined;
  let scratch: string | undefined;
  let s3Options: S3Options;

  beforeAll(async () => {
    if (backend !== 's3') return;
    scratch = execFileSync('mktemp', ['-d'], { encoding: 'utf8' }).trim();
    server = new S3rver({ port: 0, address: '127.0.0.1', silent: true, directory: scratch });
    const { port } = await server.run();
    s3Options = {
      endpoint: `http://127.0.0.1:${port}`, region: 'us-east-1', bucket: 'synthetic-update-overlap',
      accessKeyId: 'S3RVER', secretAccessKey: 'S3RVER', forcePathStyle: true,
    };
    const client = new S3Client({
      endpoint: s3Options.endpoint, region: s3Options.region, forcePathStyle: true,
      credentials: { accessKeyId: 'S3RVER', secretAccessKey: 'S3RVER' },
    });
    try { await client.send(new CreateBucketCommand({ Bucket: s3Options.bucket })); }
    finally { client.destroy(); }
  });

  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    await server?.close();
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  });

  async function fixture() {
    // Explicit backends prevent ambient OBJECT_STORE / S3 settings being used.
    const app = newTestApp({ objectStore: 'fs', convertMode: 'inline' }, {
      objects: backend === 's3' ? new S3ObjectStore(s3Options) : null,
    });
    const created = await call('POST', '/api/pastes', jsonInit({
      type: 'text', content: OLD, filename: 'synthetic.txt', visibility: 'public',
    }, ALICE_U1));
    expect(created.status).toBe(201);
    const paste = await json<PasteResp>(created);
    expect(app.store.getPaste(paste.id).storage).toBe(backend);
    expect(await (await call('GET', `/${paste.id}/raw`)).text()).toBe(OLD);
    return { app, id: paste.id };
  }

  async function makePrivate(id: string) {
    const changed = await call('PATCH', `/api/pastes/${id}`, jsonInit({ visibility: 'private' }, ALICE_U1));
    expect(changed.status).toBe(200);
    expect((await json<PasteResp>(changed)).visibility).toBe('private');
    expect((await call('GET', `/api/pastes/${id}`)).status).toBe(404);
    expect((await call('GET', `/${id}/raw`)).status).toBe(404);
  }

  async function visibilityObserved(id: string) {
    const owner = await call('GET', `/api/pastes/${id}`, { identity: ALICE_U1 });
    expect(owner.status).toBe(200);
    const feed = await call('GET', '/api/pastes?scope=public');
    expect(feed.status).toBe(200);
    return {
      visibility: (await json<PasteResp>(owner)).visibility,
      anonymousGet: (await call('GET', `/api/pastes/${id}`)).status,
      anonymousRaw: (await call('GET', `/${id}/raw`)).status,
      inPublicFeed: (await json<{ pastes: PasteResp[] }>(feed)).pastes.some((p) => p.id === id),
    };
  }

  it('1: slow content PATCH preserves a completed private visibility PATCH', async () => {
    const { app, id } = await fixture();
    const read = vi.spyOn(app.store, 'getPaste');
    const pending = slowPatch(id, { content: NEW });
    try {
      await pending.reading;
      // The handler has read its own public snapshot and is waiting for EOF.
      expect(read).toHaveBeenCalledWith(id);
      expect(read.mock.results[0].value.visibility).toBe('public');
      await makePrivate(id);
    } finally { pending.finish(); }
    expect((await pending.response).status).toBe(200);
    expect(await visibilityObserved(id)).toEqual({
      visibility: 'private', anonymousGet: 404, anonymousRaw: 404, inPublicFeed: false,
    });
  });

  it('2: slow metadata-only PATCH preserves a completed content PATCH body', async () => {
    const { app, id } = await fixture();
    const oldRef = app.store.getPaste(id).blobRef;
    const read = vi.spyOn(app.store, 'getPaste');
    const pending = slowPatch(id, { language: 'markdown' });
    try {
      await pending.reading;
      expect(read).toHaveBeenCalledWith(id);
      expect(read.mock.results[0].value.blobRef).toBe(oldRef);
      const changed = await call('PATCH', `/api/pastes/${id}`, jsonInit({ content: NEW }, ALICE_U1));
      expect(changed.status).toBe(200);
      expect(app.store.getPaste(id).blobRef).not.toBe(oldRef);
      expect(await (await call('GET', `/${id}/raw`)).text()).toBe(NEW);
    } finally { pending.finish(); }
    expect((await pending.response).status).toBe(200);
    const raw = await call('GET', `/${id}/raw`);
    expect({ status: raw.status, body: await raw.text() }).toEqual({ status: 200, body: NEW });
  });

  it('3: MCP update_paste preserves a completed private visibility PATCH', async () => {
    const { app, id } = await fixture();
    const entered = deferred();
    const release = deferred();
    const write = app.store.writePasteBytes.bind(app.store);
    // Test-only wrapping of this app's real store: the tool already fetched
    // its row when it reaches stageContent -> writePasteBytes. No source hook.
    vi.spyOn(app.store, 'writePasteBytes').mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return write(...args);
    });
    const pending = call('POST', '/mcp', jsonInit({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'update_paste', arguments: { id, content: NEW } },
    }, ALICE_U1));
    try {
      await entered.promise;
      await makePrivate(id);
    } finally { release.resolve(); }
    const response = await pending;
    expect(response.status).toBe(200);
    const rpc = await json<{ error?: unknown; result: { isError?: boolean } }>(response);
    expect(rpc.error).toBeUndefined();
    expect(rpc.result.isError).not.toBe(true);
    expect(await visibilityObserved(id)).toEqual({
      visibility: 'private', anonymousGet: 404, anonymousRaw: 404, inPublicFeed: false,
    });
  });
});
