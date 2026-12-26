// Port of internal/api/api_test.go.
import { describe, expect, it } from 'vitest';
import { ALICE_U1, call, ident, json, jsonInit, multipartBody, newTestApp } from '../../../../test/helpers';
import type { PasteResp } from './api';
import { anonymous } from '#lib/server/auth/identity.ts';

const create = (body: Record<string, unknown>, identity = ALICE_U1) => call('POST', '/api/pastes', jsonInit(body, identity));

describe('api', () => {
  it('TestCreateJSONAndGetRaw', async () => {
    newTestApp();
    const rec = await create({ type: 'text', content: 'hello', language: 'txt', expires_in: '1h' });
    expect(rec.status, 'create').toBe(201);
    const resp = await json<PasteResp>(rec);
    expect(resp.id !== '' && resp.size === 5, `bad resp: ${JSON.stringify(resp)}`).toBe(true);
    const raw = await call('GET', '/' + resp.id + '/raw', { identity: ALICE_U1 });
    expect(raw.status).toBe(200);
    expect(await raw.text()).toBe('hello');
  });

  it('a multipart body over the limit is a 413 on create and on attach (paste#38)', async () => {
    newTestApp({ maxBody: 1024 });
    const { body, contentType } = multipartBody([{ name: 'file', filename: 'big.bin', data: new Uint8Array(4096) }]);
    const headers = { 'Content-Type': contentType };
    const created = await call('POST', '/api/pastes', { body, headers, identity: ALICE_U1 });
    expect(created.status).toBe(413);
    expect(await json(created)).toEqual({ error: 'body exceeds limit' });

    const small = multipartBody([{ name: 'file', filename: 'a.txt', data: new TextEncoder().encode('hi') }]);
    const own = await call('POST', '/api/pastes', { body: small.body, headers: { 'Content-Type': small.contentType }, identity: ALICE_U1 });
    const { id } = await json<PasteResp>(own);
    const attached = await call('POST', `/api/pastes/${id}/files`, { body, headers, identity: ALICE_U1 });
    expect(attached.status).toBe(413);
  });

  it('TestCreateMultipartFile', async () => {
    newTestApp();
    // Minimal PNG header bytes so DetectContentType returns image/png.
    const { body, contentType } = multipartBody([
      { name: 'file', filename: 'shot.png', data: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]) },
      { name: 'expires_in', value: '1d' },
    ]);
    const rec = await call('POST', '/api/pastes', { body, headers: { 'Content-Type': contentType }, identity: ALICE_U1 });
    expect(rec.status, 'multipart').toBe(201);
    const resp = await json<PasteResp>(rec);
    expect(resp.kind).toBe('image');
  });

  it('TestRawText', async () => {
    newTestApp();
    const rec = await call('POST', '/api/pastes?expires_in=permanent', {
      body: 'hi there', headers: { 'Content-Type': 'text/plain' }, identity: ALICE_U1,
    });
    expect(rec.status, await rec.clone().text()).toBe(201);
  });

  it('TestDeleteOwnership', async () => {
    newTestApp();
    const resp = await json<PasteResp>(await create({ type: 'text', content: 'x' }));
    // owner u1 may delete
    const rec = await call('DELETE', '/api/pastes/' + resp.id, { identity: ALICE_U1 });
    expect(rec.status, 'delete by owner').toBe(204);
  });

  it('TestVisibilityAccess', async () => {
    // Private paste as alice; bob and anonymous 404 on both
    // /api/pastes/{id} and /{id}/raw. Same store, different identities.
    newTestApp();
    const alice = ident('u-alice', 'alice');
    const bob = ident('u-bob', 'bob');
    const anon = anonymous();
    const rec = await create({ type: 'text', content: 'secret', visibility: 'private' }, alice);
    expect(rec.status, 'alice create').toBe(201);
    const p = await json<PasteResp>(rec);
    expect(p.visibility, 'visibility round-trip').toBe('private');
    const cases: [string, typeof alice, string, number][] = [
      ['alice meta', alice, '/api/pastes/' + p.id, 200],
      ['alice raw', alice, '/' + p.id + '/raw', 200],
      ['bob meta', bob, '/api/pastes/' + p.id, 404],
      ['bob raw', bob, '/' + p.id + '/raw', 404],
      ['anon meta', anon, '/api/pastes/' + p.id, 404],
      ['anon raw', anon, '/' + p.id + '/raw', 404],
    ];
    for (const [name, who, path, want] of cases) {
      const r = await call('GET', path, { identity: who });
      await r.arrayBuffer();
      expect(r.status, name).toBe(want);
    }
  });

  it('TestVisibilityInvalidValueRejected', async () => {
    newTestApp();
    const rec = await create({ type: 'text', content: 'x', visibility: 'world' });
    expect(rec.status, 'invalid visibility should 400').toBe(400);
  });

  it('TestCustomSlugCreatesAndConflicts', async () => {
    newTestApp();
    let rec = await create({ type: 'text', content: 'x', slug: 'my-design-doc' });
    expect(rec.status, 'first create').toBe(201);
    const p = await json<PasteResp>(rec);
    expect(p.id, 'id round-trip').toBe('my-design-doc');
    // reachable at /{slug}/raw
    rec = await call('GET', '/my-design-doc/raw', { identity: ALICE_U1 });
    expect(rec.status).toBe(200);
    expect(await rec.text()).toBe('x');
    // same slug again → 409
    rec = await create({ type: 'text', content: 'y', slug: 'my-design-doc' });
    expect(rec.status, 'conflict').toBe(409);
  });

  it('TestCustomSlugRejectsBadInput', async () => {
    newTestApp();
    for (const bad of ['ab', 'UP', 'has space', 'new', 'two--bad', '-lead', 'trail-']) {
      const rec = await create({ type: 'text', content: 'x', slug: bad });
      expect(rec.status, `slug=${JSON.stringify(bad)} body=${await rec.text()}`).toBe(400);
    }
  });

  it('TestVisibilityDefaultsUnlisted', async () => {
    newTestApp();
    const rec = await create({ type: 'text', content: 'x' });
    expect(rec.status).toBe(201);
    const p = await json<PasteResp>(rec);
    expect(p.visibility, 'default visibility').toBe('unlisted');
  });

  it('TestEditPasteByOwner', async () => {
    newTestApp();
    let rec = await create({ type: 'text', content: 'first', language: 'md' });
    expect(rec.status, 'create').toBe(201);
    const p = await json<PasteResp>(rec);
    rec = await call('PATCH', '/api/pastes/' + p.id, jsonInit({ content: 'second', language: 'go', visibility: 'public' }, ALICE_U1));
    expect(rec.status, 'edit').toBe(200);
    const p2 = await json<PasteResp>(rec);
    expect(p2.language === 'go' && p2.visibility === 'public' && p2.size === 'second'.length, `edit didn't take: ${JSON.stringify(p2)}`).toBe(true);
    expect(p2.updated_at, 'expected updated_at to be set after edit').toBeDefined();
    rec = await call('GET', '/' + p.id + '/raw', { identity: ALICE_U1 });
    expect(rec.status).toBe(200);
    expect(await rec.text()).toBe('second');
  });

  it('TestEditPasteForbiddenForNonOwner', async () => {
    newTestApp();
    const alice = ident('u-alice', 'alice');
    const bob = ident('u-bob', 'bob');
    let rec = await create({ type: 'text', content: "alice's" }, alice);
    expect(rec.status, 'create').toBe(201);
    const p = await json<PasteResp>(rec);
    rec = await call('PATCH', '/api/pastes/' + p.id, jsonInit({ content: 'bob was here' }, bob));
    expect(rec.status, 'bob edit').toBe(403);
  });

  it('editing an image, video or file paste never replaces its bytes with the form\'s empty text', async () => {
    newTestApp();
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const { body, contentType } = multipartBody([{ name: 'file', filename: 'shot.png', data: png }]);
    let rec = await call('POST', '/api/pastes', { body, headers: { 'Content-Type': contentType }, identity: ALICE_U1 });
    expect(rec.status).toBe(201);
    const p = await json<PasteResp>(rec);
    // What the edit form sends for it: its empty textarea, plus the metadata that changed.
    rec = await call('PATCH', '/api/pastes/' + p.id, jsonInit({ content: '', filename: 'shot.png', language: '', visibility: 'public', expires_in: '1h' }, ALICE_U1));
    expect(rec.status).toBe(200);
    const p2 = await json<PasteResp>(rec);
    expect([p2.visibility, p2.size]).toEqual(['public', png.length]);
    // Text for a file paste is refused, and changes nothing.
    rec = await call('PATCH', '/api/pastes/' + p.id, jsonInit({ content: 'oops', visibility: 'private' }, ALICE_U1));
    expect(rec.status).toBe(400);
    expect(await rec.text()).toMatch(/image file; its content cannot be replaced with text/);
    rec = await call('GET', '/' + p.id + '/raw', { identity: ALICE_U1 });
    expect(new Uint8Array(await rec.arrayBuffer())).toEqual(png);
    expect((await json<PasteResp>(await call('GET', '/api/pastes/' + p.id, { identity: ALICE_U1 }))).visibility).toBe('public');
  });

  it('TestListScoped', async () => {
    newTestApp();
    for (let i = 0; i < 3; i++) await create({ type: 'text', content: 'x' });
    const rec = await call('GET', '/api/pastes', { identity: ALICE_U1 });
    expect(rec.status).toBe(200);
    const page = await json<{ pastes: PasteResp[] }>(rec);
    expect(page.pastes.length).toBe(3);
  });
});

// ---- behaviour pinned from the Go source (not in the Go test file) ----------

describe('api wire details (from Go source)', () => {
  it('JSON bodies are Go json.Encoder output (HTML-escaped, trailing newline)', async () => {
    newTestApp();
    const rec = await call('POST', '/api/pastes', { body: '{not json', headers: { 'Content-Type': 'application/json' }, identity: ALICE_U1 });
    expect(rec.status).toBe(400);
    expect(rec.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await rec.text()).toBe('{"error":"invalid json: invalid character \'n\' looking for beginning of object key string"}\n');
  });

  it('unsupported Content-Type → 415', async () => {
    newTestApp();
    const rec = await call('POST', '/api/pastes', { body: 'x', headers: { 'Content-Type': 'image/png' }, identity: ALICE_U1 });
    expect(rec.status).toBe(415);
    expect(await rec.text()).toBe('{"error":"unsupported Content-Type"}\n');
  });

  it('/api/uploads always fails: Go dropped the multipart boundary (kept bug)', async () => {
    newTestApp();
    const { body, contentType } = multipartBody([{ name: 'content', value: 'hi' }]);
    const rec = await call('POST', '/api/uploads', { body, headers: { 'Content-Type': contentType }, identity: ALICE_U1 });
    expect(rec.status).toBe(400);
    expect(await json(rec)).toEqual({ error: 'multipart: no multipart boundary param in Content-Type' });
  });

  it('slug check: 200 free, 400 + X-Slug-Reason invalid, 409 taken', async () => {
    newTestApp();
    expect((await call('HEAD', '/api/slug/free-one', { identity: ALICE_U1 })).status).toBe(200);
    const bad = await call('HEAD', '/api/slug/ab', { identity: ALICE_U1 });
    expect(bad.status).toBe(400);
    expect(Buffer.from(bad.headers.get('x-slug-reason')!, 'latin1').toString('utf8')).toBe('slug must be 3–40 characters');
    await create({ type: 'text', content: 'x', slug: 'taken-one' });
    expect((await call('GET', '/api/slug/taken-one', { identity: ALICE_U1 })).status).toBe(409);
  });

  it('raw download headers + file inline disposition', async () => {
    newTestApp();
    const p = await json<PasteResp>(await create({ type: 'file', content: 'AAEC', encoding: 'base64', filename: 'a"b/c.bin' }));
    const r = await call('GET', `/${p.id}/raw`);
    expect(r.headers.get('content-type')).toBe('application/octet-stream');
    expect(r.headers.get('content-disposition')).toBe('inline');
    expect(r.headers.get('content-length')).toBe('3');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    await r.arrayBuffer();
    const d = await call('GET', `/${p.id}/dl`);
    expect(d.headers.get('content-disposition')).toBe('attachment; filename=c.bin');
    expect([...new Uint8Array(await d.arrayBuffer())]).toEqual([0, 1, 2]);
  });

  it('raw 404 body is Go http.NotFound text', async () => {
    newTestApp();
    const r = await call('GET', '/nope1234/raw');
    expect(r.status).toBe(404);
    expect(r.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await r.text()).toBe('404 page not found\n');
  });

  it('search response keys are sorted and owner-only metadata scoped', async () => {
    newTestApp();
    await create({ type: 'text', filename: 'needle.txt', content: 'bodyonly haystack', visibility: 'public' });
    const r = await call('GET', '/api/search?q=needle', { identity: ALICE_U1 });
    const text = await r.text();
    expect(text.startsWith('{"pastes":[')).toBe(true);
    expect(text.endsWith(',"query":"needle"}\n')).toBe(true);
    expect(text).toContain('needle.txt');
    // Body text never matches and other users never see Alice's paste.
    const bodyRes = await json<{ pastes: PasteResp[] }>(
      await call('GET', '/api/search?q=bodyonly', { identity: ALICE_U1 }),
    );
    expect(bodyRes.pastes).toEqual([]);
    const bob = { ...ALICE_U1, userId: 'u2', username: 'bob' };
    const otherRes = await json<{ pastes: PasteResp[] }>(await call('GET', '/api/search?q=needle', { identity: bob }));
    expect(otherRes.pastes).toEqual([]);
  });

  it('update on an expired paste → 410', async () => {
    const a = newTestApp();
    const p = await json<PasteResp>(await create({ type: 'text', content: 'x', expires_in: '1ns' }));
    await new Promise((r) => setTimeout(r, 1100));
    void a;
    const r = await call('PATCH', '/api/pastes/' + p.id, jsonInit({ language: 'go' }, ALICE_U1));
    expect(r.status).toBe(410);
    expect(await json(r)).toEqual({ error: 'paste expired' });
  });
});
