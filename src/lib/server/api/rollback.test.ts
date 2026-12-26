// paste#21 rollback: OBJECT_STORE decides only where NEW uploads go. With
// the S3 settings kept, OBJECT_STORE=fs still serves and deletes rows whose
// bytes are in the bucket; without them those rows answer 503 and startup
// says how many there are.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALICE_U1, call, json, multipartBody, newTestApp } from '../../../../test/helpers';
import { initApp, type App } from '#lib/server/app.ts';
import { loadConfig } from '#lib/server/config.ts';
import { objectStoreFor } from '#lib/server/objectstore.ts';
import { startup } from '#lib/server/pipeline.ts';
import { MemoryObjectStore, S3ObjectStore, pasteObjectKey, type ObjectStore } from '#lib/server/storage/index.ts';
import type { PasteResp } from './api';

const VIDEO = Buffer.from(Array.from({ length: 500 }, (_, i) => i % 251));

async function upload(data = VIDEO): Promise<PasteResp> {
  const { body, contentType } = multipartBody([{ name: 'file', filename: 'clip.mp4', data, contentType: 'video/mp4' }]);
  const res = await call('POST', '/api/pastes', { body, headers: { 'Content-Type': contentType }, identity: ALICE_U1 });
  expect(res.status, await res.clone().text()).toBe(201);
  return json<PasteResp>(res);
}

/** Restart the app on the same data directory with another object-store setup. */
function restart(a: App, opts: { objects: ObjectStore | null; writeToObjects?: boolean }): App {
  return initApp({ ...a.config }, opts);
}

let restarted: App | null = null;
afterEach(() => {
  restarted?.store.close();
  restarted = null;
  vi.restoreAllMocks();
});

const S3_ENV = {
  SESSION_SECRET: 's'.repeat(32), S3_ENDPOINT: 'https://fsn1.your-objectstorage.com', S3_REGION: 'fsn1', S3_BUCKET: 'paste',
  S3_ACCESS_KEY_ID: 'AKIDEXAMPLE', S3_SECRET_ACCESS_KEY: 'very-secret-value',
};

describe('OBJECT_STORE=fs with the S3 settings kept (rollback)', () => {
  it('builds the bucket client from the settings, whatever OBJECT_STORE says', () => {
    expect(objectStoreFor(loadConfig({ ...S3_ENV, OBJECT_STORE: 'fs' }))).toBeInstanceOf(S3ObjectStore);
    expect(objectStoreFor(loadConfig({ ...S3_ENV, OBJECT_STORE: 's3' }))).toBeInstanceOf(S3ObjectStore);
    expect(objectStoreFor(loadConfig({ SESSION_SECRET: 's'.repeat(32) }))).toBeNull();
  });

  it('partial S3 settings are a startup error even with OBJECT_STORE=fs', () => {
    expect(() => loadConfig({ SESSION_SECRET: 's'.repeat(32), OBJECT_STORE: 'fs', S3_BUCKET: 'paste', S3_SECRET_ACCESS_KEY: 'very-secret-value' })).toThrow(
      'S3 settings are incomplete: set S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY_ID, or none of them',
    );
  });

  it('an s3 row still serves (and by range) and deletes; a new upload lands on the data directory', async () => {
    const mem = new MemoryObjectStore();
    const a = newTestApp({}, { objects: mem });
    const old = await upload();
    expect(a.store.getPaste(old.id).storage).toBe('s3');

    restarted = restart(a, { objects: mem, writeToObjects: false });
    expect(restarted.store.writesToObjects).toBe(false);
    const full = await call('GET', `/${old.id}/raw`);
    expect(full.status).toBe(200);
    expect(Buffer.from(await full.arrayBuffer()).equals(VIDEO)).toBe(true);
    const part = await call('GET', `/${old.id}/raw`, { headers: { Range: 'bytes=10-19' } });
    expect(part.status).toBe(206);
    expect(Buffer.from(await part.arrayBuffer()).equals(VIDEO.subarray(10, 20))).toBe(true);

    const objectsBefore = mem.objects.size;
    const fresh = await upload(Buffer.from('new bytes'));
    const row = restarted.store.getPaste(fresh.id);
    expect(row.storage).toBe('fs');
    expect(mem.objects.size, 'a new upload went to the bucket under OBJECT_STORE=fs').toBe(objectsBefore);

    const key = pasteObjectKey(old.id, restarted.store.getPaste(old.id).blobRef);
    expect((await call('DELETE', `/api/pastes/${old.id}`, { identity: ALICE_U1 })).status).toBe(204);
    expect(mem.objects.has(key), 'the s3 row was deleted but its object stayed').toBe(false);
  });
});

describe('OBJECT_STORE=fs without S3 settings', () => {
  it('s3 rows answer 503, and startup warns once with their count', async () => {
    const mem = new MemoryObjectStore();
    const a = newTestApp({}, { objects: mem });
    const one = await upload();
    await upload(Buffer.from('second'));
    restarted = restart(a, { objects: null });

    const lines: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((s: string | Uint8Array) => (lines.push(String(s)), true));
    startup(restarted);
    vi.restoreAllMocks();
    // (open mode adds its own warning; only the object-store one is counted here)
    const warns = lines.map((l) => JSON.parse(l)).filter((l) => l.level === 'warn' && l.msg !== 'open_mode_no_oauth');
    expect(warns).toEqual([expect.objectContaining({ msg: 'object_rows_without_s3_settings', count: 2 })]);

    const res = await call('GET', `/${one.id}/raw`);
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('storage unavailable');
  });
});
