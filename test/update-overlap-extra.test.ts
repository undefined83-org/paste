import Database from 'better-sqlite3';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PasteResp } from '../src/lib/server/api/api';
import { ALICE_U1, call, json, jsonInit } from './helpers';
import { holdWrite, withBackends } from './overlap-helpers';

withBackends((fixture) => {
  describe.each(['PATCH', 'MCP'] as const)('%s', (path) => {
    async function edit(id: string, fields: Record<string, string>) {
      if (path === 'PATCH') return call('PATCH', `/api/pastes/${id}`, jsonInit(fields, ALICE_U1));
      return call('POST', '/mcp', jsonInit({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'update_paste', arguments: { id, ...fields } },
      }, ALICE_U1));
    }
    async function assertSuccess(response: Response) {
      expect(response.status).toBe(200);
      if (path === 'MCP') expect((await response.json()).result.isError).not.toBe(true);
    }
    async function create() {
      const app = fixture();
      const response = await call('POST', '/api/pastes', jsonInit({
        type: 'text', content: 'synthetic original', filename: 'original.txt', language: 'text',
      }, ALICE_U1));
      expect(response.status).toBe(201);
      const { id } = await json<PasteResp>(response);
      return { app, id };
    }
    async function expectBlobGone(app: ReturnType<typeof fixture>, id: string, ref: string) {
      if (app.store.objects) expect(await app.store.objects.head(`pastes/${id}/${ref}`)).toBeNull();
      else {
        const fs = await import('node:fs');
        expect(fs.existsSync(app.store.blobPathFor(id, ref))).toBe(false);
      }
    }

    it('preserves concurrent filename, language, expiry and password, and recomputes MIME', async () => {
      const { app, id } = await create();
      const gate = holdWrite(app.store);
      const pending = edit(id, { content: 'synthetic final body' });
      let expiry: Date | null = null;
      try {
        await gate.entered;
        const response = await call('PATCH', `/api/pastes/${id}`, jsonInit({
          filename: 'changed.html', language: 'html', expires_in: '1d', password: 'synthetic password',
        }, ALICE_U1));
        expect(response.status).toBe(200);
        expiry = app.store.getPaste(id).expiresAt;
      } finally { gate.release(); }
      await assertSuccess(await pending);
      expect(app.store.getPaste(id)).toMatchObject({
        filename: 'changed.html', language: 'html', expiresAt: expiry, contentType: 'text/html; charset=utf-8',
      });
      expect(app.store.getPaste(id).passwordHash).not.toBe('');
      expect((await call('GET', `/${id}/raw`)).status).toBe(401);
      const raw = await call('GET', `/${id}/raw`, { identity: ALICE_U1 });
      expect(raw.status).toBe(200);
      expect(await raw.text()).toBe('synthetic final body');
    });

    it('keeps the last content writer and removes the superseded blob', async () => {
      const { app, id } = await create();
      const gate = holdWrite(app.store);
      const pending = edit(id, { content: 'synthetic last writer', filename: 'last.txt' });
      let superseded = '';
      try {
        await gate.entered;
        await assertSuccess(await edit(id, { content: 'synthetic first writer' }));
        superseded = app.store.getPaste(id).blobRef;
      } finally { gate.release(); }
      await assertSuccess(await pending);
      const raw = await call('GET', `/${id}/raw`);
      expect(raw.status).toBe(200);
      expect(await raw.text()).toBe('synthetic last writer');
      await expectBlobGone(app, id, superseded);
    });

    it('keeps a staged copy of the original bytes while another writer replaces them', async () => {
      const { app, id } = await create();
      const gate = holdWrite(app.store);
      const pending = edit(id, { content: 'synthetic original' });
      let superseded = '';
      try {
        await gate.entered;
        // A metadata write must not release another request's staging pin.
        expect((await call('PATCH', `/api/pastes/${id}`, jsonInit({ language: 'markdown' }, ALICE_U1))).status).toBe(200);
        await assertSuccess(await edit(id, { content: 'synthetic intervening body' }));
        superseded = app.store.getPaste(id).blobRef;
      } finally { gate.release(); }
      await assertSuccess(await pending);
      const raw = await call('GET', `/${id}/raw`);
      expect(raw.status).toBe(200);
      expect(await raw.text()).toBe('synthetic original');
      await expectBlobGone(app, id, superseded);
    });

    it('rejected same-byte staging does not remove the live body', async () => {
      const { app, id } = await create();
      const gate = holdWrite(app.store);
      const pending = edit(id, { content: 'synthetic original' });
      try {
        await gate.entered;
        const db = new Database(join(app.config.dataDir, 'paste.sqlite'));
        try { db.prepare('UPDATE pastes SET owner_id = ? WHERE id = ?').run('other-owner', id); }
        finally { db.close(); }
      } finally { gate.release(); }
      const response = await pending;
      if (path === 'PATCH') expect(response.status).toBe(403);
      else expect((await response.json()).result.isError).toBe(true);
      const raw = await call('GET', `/${id}/raw`);
      expect(raw.status).toBe(200);
      expect(await raw.text()).toBe('synthetic original');
    });

    it('returns the normal missing response and removes staged bytes after deletion', async () => {
      const { app, id } = await create();
      const gate = holdWrite(app.store);
      const pending = edit(id, { content: 'synthetic abandoned body' });
      try {
        await gate.entered;
        expect((await call('DELETE', `/api/pastes/${id}`, { identity: ALICE_U1 })).status).toBe(204);
      } finally { gate.release(); }
      const response = await pending;
      if (path === 'PATCH') expect(response.status).toBe(404);
      else expect((await response.json()).result).toMatchObject({ isError: true, content: [{ text: 'paste not found' }] });
      expect((await call('GET', `/${id}/raw`)).status).toBe(404);
      await expectBlobGone(app, id, gate.staged().ref);
    });

    it('rechecks the owner after staging', async () => {
      const { app, id } = await create();
      const gate = holdWrite(app.store);
      const pending = edit(id, { content: 'synthetic unauthorized body' });
      try {
        await gate.entered;
        const db = new Database(join(app.config.dataDir, 'paste.sqlite'));
        try { db.prepare('UPDATE pastes SET owner_id = ? WHERE id = ?').run('other-owner', id); }
        finally { db.close(); }
      } finally { gate.release(); }
      const response = await pending;
      if (path === 'PATCH') expect(response.status).toBe(403);
      else expect((await response.json()).result).toMatchObject({ isError: true, content: [{ text: 'forbidden: not your paste' }] });
      expect(await (await call('GET', `/${id}/raw`)).text()).toBe('synthetic original');
      await expectBlobGone(app, id, gate.staged().ref);
    });
  });
});
