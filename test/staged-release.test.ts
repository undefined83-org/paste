// A refused paste write keeps its pin until removeBlob, so a second writer of
// the same bytes survives the rollback. Real row writes fail here, not mocks of
// createPaste or updatePaste.
import { expect, it, vi } from 'vitest';
import { ALICE_U1, call, json, jsonInit } from './helpers';
import { withBackends } from './overlap-helpers';

const OLD = 'synthetic original';
const SAME = 'synthetic same bytes';

function refuse(store: { db: { prepare: (sql: string) => unknown } }, statement: string) {
  const prepare = store.db.prepare.bind(store.db);
  return vi.spyOn(store.db, 'prepare').mockImplementation(((sql: string) => {
    if (sql.includes(statement)) throw new Error('synthetic SQLITE_FULL');
    return prepare(sql);
  }) as never);
}

/** Staged writes still holding a pin. */
const pins = (store: unknown) => [...(store as { pinned: Map<string, number> }).pinned.values()].reduce((a, b) => a + b, 0);

withBackends((fixture) => {
  async function create(app: ReturnType<typeof fixture>) {
    const res = await call('POST', '/api/pastes', jsonInit({ type: 'text', content: OLD, filename: 'a.txt', visibility: 'public' }, ALICE_U1));
    return (await json<{ id: string }>(res)).id;
  }

  it('a refused PATCH leaves the other same-ref writer its bytes', async () => {
    const app = fixture();
    const { store } = app;
    const id = await create(app);
    const other = await store.writePasteBytes(id, 'text', SAME);
    const row = refuse(store as never, 'UPDATE pastes');
    const res = await call('PATCH', `/api/pastes/${id}`, jsonInit({ content: SAME }, ALICE_U1));
    row.mockRestore();
    expect(res.status).toBe(500);
    expect(await (await call('GET', `/${id}/raw`)).text()).toBe(OLD);

    await store.updatePaste({ ...store.getPaste(id), size: other.size, blobRef: other.ref, storage: other.storage }, true);
    expect(await (await call('GET', `/${id}/raw`)).text()).toBe(SAME);
  });

  it('a refused update stays pinned until removeBlob', async () => {
    const app = fixture();
    const { store } = app;
    const id = await create(app);
    const a = await store.writePasteBytes(id, 'text', SAME);
    const b = await store.writePasteBytes(id, 'text', SAME);
    expect(b.ref).toBe(a.ref);
    expect(pins(store)).toBe(2);

    const row = refuse(store as never, 'UPDATE pastes');
    await expect(store.updatePaste({ ...store.getPaste(id), size: a.size, blobRef: a.ref, storage: a.storage }, true))
      .rejects.toThrow('synthetic SQLITE_FULL');
    row.mockRestore();
    expect(pins(store)).toBe(2);
    await store.removeBlob(id, a.ref, a.storage);
    expect(pins(store)).toBe(1);

    await store.updatePaste({ ...store.getPaste(id), size: b.size, blobRef: b.ref, storage: b.storage }, true);
    expect(pins(store)).toBe(0);
    expect(await (await call('GET', `/${id}/raw`)).text()).toBe(SAME);
  });

  it('a committed update survives a failed cleanup of the superseded object', async () => {
    const app = fixture();
    const { store } = app;
    const id = await create(app);
    const a = await store.writePasteBytes(id, 'text', SAME);
    const b = await store.writePasteBytes(id, 'text', SAME);
    const lookup = vi.spyOn(store as unknown as { objectKeysInUse(id: string): Set<string> }, 'objectKeysInUse').mockImplementationOnce(() => {
      throw new Error('synthetic SQLITE_BUSY');
    });
    await store.updatePaste({ ...store.getPaste(id), size: a.size, blobRef: a.ref, storage: a.storage }, true);
    lookup.mockRestore();
    expect(pins(store)).toBe(1);

    await store.updatePaste({ ...store.getPaste(id), size: b.size, blobRef: b.ref, storage: b.storage }, true);
    expect(pins(store)).toBe(0);
    expect(await (await call('GET', `/${id}/raw`)).text()).toBe(SAME);
  });

  it('a committed update resolves when cleanup itself rejects', async () => {
    const app = fixture();
    const { store } = app;
    const id = await create(app);
    const a = await store.writePasteBytes(id, 'text', SAME);
    const b = await store.writePasteBytes(id, 'text', SAME);
    const cleanup = vi.spyOn(store as unknown as { dropObjects(refs: unknown[]): Promise<void> }, 'dropObjects')
      .mockRejectedValueOnce(new Error('synthetic ENOSPC'));
    await store.updatePaste({ ...store.getPaste(id), size: a.size, blobRef: a.ref, storage: a.storage }, true);
    cleanup.mockRestore();
    expect(pins(store)).toBe(1);

    await store.updatePaste({ ...store.getPaste(id), size: b.size, blobRef: b.ref, storage: b.storage }, true);
    expect(pins(store)).toBe(0);
    expect(await (await call('GET', `/${id}/raw`)).text()).toBe(SAME);
  });

  it('a refused create leaves the other same-ref writer its bytes', async () => {
    const { store } = fixture();
    const id = 'staged01';
    const a = await store.writePasteBytes(id, 'text', SAME);
    const b = await store.writePasteBytes(id, 'text', SAME);
    expect(pins(store)).toBe(2);
    const paste = (w: typeof a) => ({ id, kind: 'text', visibility: 'unlisted', ownerId: '', size: w.size, blobRef: w.ref, storage: w.storage }) as never;

    const row = refuse(store as never, 'INSERT INTO pastes');
    expect(() => store.createPaste(paste(a))).toThrow('synthetic SQLITE_FULL');
    row.mockRestore();
    expect(pins(store)).toBe(2);
    await store.removeBlob(id, a.ref, a.storage);
    expect(pins(store)).toBe(1);

    store.createPaste(paste(b));
    expect(pins(store)).toBe(0);
    expect(await (await call('GET', `/${id}/raw`)).text()).toBe(SAME);
  });
});
