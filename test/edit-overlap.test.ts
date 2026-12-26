// Synthetic no-JS edit action races against the real PATCH/storage paths.
import fs from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { isHttpError, isRedirect } from '@sveltejs/kit';
import { expect, it, vi } from 'vitest';
import { actions } from '../src/routes/[id=pasteid]/edit/+page.server';
import { ALICE_U1, call, json, jsonInit } from './helpers';
import { deferred, holdWrite, withBackends } from './overlap-helpers';

type EditEvent = Parameters<NonNullable<typeof actions.default>>[0];
const OLD = 'synthetic original form body';
const NEW = 'synthetic replacement form body';

async function submit(id: string, request: Request) {
  try {
    await actions.default!({
      request, url: new URL(request.url), params: { id },
      locals: { identity: ALICE_U1, requestId: 'synthetic-form-overlap' },
    } as EditEvent);
  } catch (e) {
    if (isHttpError(e) || isRedirect(e)) return e;
    throw e;
  }
  throw new Error('expected an edit redirect or HTTP error');
}

function form(id: string, fields: Record<string, string>) {
  return submit(id, new Request(`http://test.local/${id}/edit`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  }));
}

function slowForm(id: string, fields: Record<string, string>) {
  const reading = deferred();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
    pull() { reading.resolve(); },
  }, { highWaterMark: 0 });
  const request = new Request(`http://test.local/${id}/edit`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body, duplex: 'half',
  } as RequestInit & { duplex: 'half' });
  const response = submit(id, request);
  return {
    response, reading: reading.promise,
    finish() {
      controller.enqueue(new TextEncoder().encode(new URLSearchParams(fields).toString()));
      controller.close();
    },
  };
}

withBackends((fixture) => {
  async function create() {
    const app = fixture();
    const response = await call('POST', '/api/pastes', jsonInit({
      type: 'text', content: OLD, filename: 'original.txt', language: 'text', visibility: 'public',
    }, ALICE_U1));
    expect(response.status).toBe(201);
    const { id } = await json<{ id: string }>(response);
    return { app, id };
  }

  async function expectGone(app: ReturnType<typeof fixture>, id: string, ref: string) {
    if (app.store.objects) expect(await app.store.objects.head(`pastes/${id}/${ref}`)).toBeNull();
    else expect(fs.existsSync(app.store.blobPathFor(id, ref))).toBe(false);
  }

  function mutate(app: ReturnType<typeof fixture>, sql: string, id: string) {
    const db = new Database(join(app.config.dataDir, 'paste.sqlite'));
    try { db.prepare(sql).run(id); }
    finally { db.close(); }
  }

  it('private visibility and concurrent metadata survive a slow content form without those fields', async () => {
    const { app, id } = await create();
    const pending = slowForm(id, { content: NEW });
    let expiry: Date | null = null;
    try {
      await pending.reading;
      expect((await call('PATCH', `/api/pastes/${id}`, jsonInit({
        visibility: 'private', filename: 'changed.html', language: 'html', expires_in: '1d',
      }, ALICE_U1))).status).toBe(200);
      expiry = app.store.getPaste(id).expiresAt;
    } finally { pending.finish(); }
    expect(await pending.response).toMatchObject({ status: 302, location: `/${id}` });
    expect(app.store.getPaste(id)).toMatchObject({
      visibility: 'private', filename: 'changed.html', language: 'html', expiresAt: expiry,
      contentType: 'text/html; charset=utf-8',
    });
    expect((await call('GET', `/${id}/raw`)).status).toBe(404);
    expect(await (await call('GET', `/${id}/raw`, { identity: ALICE_U1 })).text()).toBe(NEW);
  });

  it('a slow metadata-only form overlapping a content PATCH keeps the live body', async () => {
    const { app, id } = await create();
    const pending = slowForm(id, { language: 'markdown' });
    let liveRef = '';
    try {
      await pending.reading;
      expect((await call('PATCH', `/api/pastes/${id}`, jsonInit({ content: NEW }, ALICE_U1))).status).toBe(200);
      liveRef = app.store.getPaste(id).blobRef;
    } finally { pending.finish(); }
    expect(await pending.response).toMatchObject({ status: 302, location: `/${id}` });
    expect(app.store.getPaste(id)).toMatchObject({ blobRef: liveRef, language: 'markdown' });
    const raw = await call('GET', `/${id}/raw`);
    expect(raw.status).toBe(200);
    expect(await raw.text()).toBe(NEW);
  });

  it('returns 404 and removes staged bytes when the paste vanishes during staging', async () => {
    const { app, id } = await create();
    const gate = holdWrite(app.store);
    const pending = form(id, { content: NEW });
    try {
      await gate.entered;
      expect((await call('DELETE', `/api/pastes/${id}`, { identity: ALICE_U1 })).status).toBe(204);
    } finally { gate.release(); }
    expect(await pending).toMatchObject({ status: 404 });
    await expectGone(app, id, gate.staged().ref);
  });

  it('removes and unpins staged bytes when updatePaste fails', async () => {
    const { app, id } = await create();
    const gate = holdWrite(app.store);
    const pending = form(id, { content: NEW });
    try {
      await gate.entered;
      vi.spyOn(app.store, 'updatePaste').mockRejectedValueOnce(new Error('synthetic DB refusal'));
    } finally { gate.release(); }
    expect(await pending).toMatchObject({ status: 500 });
    await expectGone(app, id, gate.staged().ref);
    expect(await (await call('GET', `/${id}/raw`)).text()).toBe(OLD);
  });

  it('rechecks owner and discards staged bytes after ownership changes', async () => {
    const { app, id } = await create();
    const gate = holdWrite(app.store);
    const pending = form(id, { content: NEW });
    try {
      await gate.entered;
      mutate(app, "UPDATE pastes SET owner_id = 'synthetic-other-owner' WHERE id = ?", id);
    } finally { gate.release(); }
    expect(await pending).toMatchObject({ status: 403 });
    await expectGone(app, id, gate.staged().ref);
    expect(await (await call('GET', `/${id}/raw`)).text()).toBe(OLD);
  });

  it('rechecks expiry and discards staged bytes after expiry', async () => {
    const { app, id } = await create();
    const gate = holdWrite(app.store);
    const pending = form(id, { content: NEW });
    try {
      await gate.entered;
      mutate(app, 'UPDATE pastes SET expires_at = 1 WHERE id = ?', id);
    } finally { gate.release(); }
    expect(await pending).toMatchObject({ status: 410 });
    await expectGone(app, id, gate.staged().ref);
  });

  it('rechecks kind and discards staged text when the row is now an image', async () => {
    const { app, id } = await create();
    const gate = holdWrite(app.store);
    const pending = form(id, { content: NEW });
    try {
      await gate.entered;
      mutate(app, "UPDATE pastes SET kind = 'image' WHERE id = ?", id);
    } finally { gate.release(); }
    expect(await pending).toMatchObject({ status: 400 });
    await expectGone(app, id, gate.staged().ref);
    expect(await (await call('GET', `/${id}/raw`)).text()).toBe(OLD);
  });

  it('failed same-byte staging preserves the live body and releases its pin', async () => {
    const { app, id } = await create();
    const gate = holdWrite(app.store);
    const pending = form(id, { content: OLD });
    try {
      await gate.entered;
      vi.spyOn(app.store, 'updatePaste').mockRejectedValueOnce(new Error('synthetic DB refusal'));
    } finally { gate.release(); }
    expect(await pending).toMatchObject({ status: 500 });
    expect(await (await call('GET', `/${id}/raw`)).text()).toBe(OLD);
    expect((await call('DELETE', `/api/pastes/${id}`, { identity: ALICE_U1 })).status).toBe(204);
    await expectGone(app, id, gate.staged().ref);
  });
});
