import { Readable } from 'node:stream';
import { expect, it } from 'vitest';
import { NameTakenError } from '../src/lib/server/storage/types';
import { ALICE_U1, call, json, jsonInit, multipartBody } from './helpers';
import { deferred, holdWrite, withBackends } from './overlap-helpers';

withBackends((fixture) => {
  it('a losing multipart create keeps the winner body at the shared slug and digest', async () => {
    const app = fixture();
    const bytes = Buffer.from('synthetic identical multipart bytes');
    const slug = 'synthetic-same-slug';
    function create() {
      const mp = multipartBody([
        { name: 'slug', value: slug },
        { name: 'file', filename: 'synthetic.txt', contentType: 'text/plain', data: bytes },
      ]);
      return call('POST', '/api/pastes', {
        body: mp.body, headers: { 'Content-Type': mp.contentType }, identity: ALICE_U1,
      });
    }
    // Both pass the real slug precheck. The first request stages its bytes,
    // then waits while the second request writes the same ref and commits.
    const gate = holdWrite(app.store);
    const loser = create();
    try {
      await gate.entered;
      expect((await create()).status).toBe(201);
      expect(app.store.getPaste(slug).blobRef).toBe(gate.staged().ref);
    } finally { gate.release(); }
    expect((await loser).status).toBe(409);
    const raw = await call('GET', `/${slug}/raw`);
    expect(raw.status).toBe(200);
    expect(Buffer.from(await raw.arrayBuffer())).toEqual(bytes);
  });

  it('an attachment insert loser keeps the winner bytes at the same name and digest', async () => {
    const app = fixture();
    const created = await call('POST', '/api/pastes', jsonInit({ type: 'text', content: 'synthetic host' }, ALICE_U1));
    const { id } = await json<{ id: string }>(created);
    const entered = deferred();
    const release = deferred();
    const bytes = Buffer.from('synthetic identical attachment');
    async function* slowBytes() {
      entered.resolve();
      await release.promise;
      yield bytes;
    }
    const loser = app.store.addAttachmentStream(id, 'same.txt', 'text/plain', Readable.from(slowBytes()), { ifAbsent: true });
    // Attach a rejection handler immediately, including on a failed assertion.
    const rejected = expect(loser).rejects.toBeInstanceOf(NameTakenError);
    try {
      await entered.promise;
      await app.store.addAttachmentStream(id, 'same.txt', 'text/plain', Readable.from([bytes]), { ifAbsent: true });
    } finally { release.resolve(); }
    await rejected;
    const raw = await call('GET', `/${id}/files/same.txt`);
    expect(raw.status).toBe(200);
    expect(Buffer.from(await raw.arrayBuffer())).toEqual(bytes);
  });
});
