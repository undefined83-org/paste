// Local, synthetic storage fixtures shared by the overlap regressions.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import S3rver from 's3rver';
import { afterAll, afterEach, beforeAll, describe, vi } from 'vitest';
import { S3ObjectStore, type S3Options } from '../src/lib/server/storage/s3';
import type { Store } from '../src/lib/server/storage/store';
import { newTestApp } from './helpers';

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

export function withBackends(tests: (fixture: () => ReturnType<typeof newTestApp>) => void) {
  describe.each(['fs', 's3'] as const)('%s overlapping writes', (backend) => {
    let server: S3rver | undefined;
    let scratch: string | undefined;
    let options: S3Options;
    beforeAll(async () => {
      if (backend !== 's3') return;
      scratch = execFileSync('mktemp', ['-d'], { encoding: 'utf8' }).trim();
      server = new S3rver({ port: 0, address: '127.0.0.1', silent: true, directory: scratch });
      const { port } = await server.run();
      options = {
        endpoint: `http://127.0.0.1:${port}`, region: 'us-east-1', bucket: 'synthetic-overlap',
        accessKeyId: 'S3RVER', secretAccessKey: 'S3RVER', forcePathStyle: true,
      };
      const client = new S3Client({
        endpoint: options.endpoint, region: options.region, forcePathStyle: true,
        credentials: { accessKeyId: 'S3RVER', secretAccessKey: 'S3RVER' },
      });
      try { await client.send(new CreateBucketCommand({ Bucket: options.bucket })); }
      finally { client.destroy(); }
    });
    afterEach(() => vi.restoreAllMocks());
    afterAll(async () => {
      await server?.close();
      if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    });
    tests(() => newTestApp({ objectStore: 'fs', convertMode: 'inline' }, {
      objects: backend === 's3' ? new S3ObjectStore(options) : null,
    }));
  });
}

/** Pause one request after the real blob write, before it can commit its row. */
export function holdWrite(store: Store) {
  const entered = deferred();
  const release = deferred();
  const write = store.writePasteBytes.bind(store);
  let staged!: Awaited<ReturnType<typeof write>>;
  vi.spyOn(store, 'writePasteBytes').mockImplementationOnce(async (...args) => {
    staged = await write(...args);
    entered.resolve();
    await release.promise;
    return staged;
  });
  return { entered: entered.promise, release: release.resolve, staged: () => staged };
}
