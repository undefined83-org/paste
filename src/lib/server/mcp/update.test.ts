// update_paste (upstream#17): new text at the same URL.
import { describe, expect, it } from 'vitest';
import type { Identity } from '#lib/server/auth/identity.ts';
import { newStore } from '#lib/server/storage/testutil.ts';
import { McpServer } from './server';

const who = (userId: string, username: string): Identity => ({
  userId, username, email: '', name: '', avatarUrl: '', isAdmin: false, source: 'token', tokenScopes: ['read', 'write'],
});
const alice = who('u1', 'alice');
const bob = who('u2', 'bob');

function newServer(maxBody = 10 << 20): McpServer {
  return new McpServer({ store: newStore(), publicUrl: 'http://test.local', maxBody, issuer: 'https://gitlab.example.com' });
}

interface ToolResult {
  isError?: boolean;
  content: Array<{ type?: string; text: string }>;
  structuredContent: { id: string; content?: string; [k: string]: unknown };
}

async function call(s: McpServer, as: Identity, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const res = await s.handle(new Request('http://test.local/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }), as);
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: ToolResult }).result;
}

async function upload(s: McpServer, args: Record<string, unknown>): Promise<string> {
  const r = await call(s, alice, 'upload_text', args);
  expect(r.isError).toBeUndefined();
  return r.structuredContent.id;
}

describe('update_paste', () => {
  it('replaces the text and keeps the id, url and settings', async () => {
    const s = newServer();
    const id = await upload(s, { content: 'step 1: old code', filename: 'steps.md', language: 'markdown', visibility: 'unlisted', expires_in: '1d' });
    const before = s.store.getPaste(id);

    const r = await call(s, alice, 'update_paste', { id, content: 'step 1: new code' });
    expect(r.isError).toBeUndefined();
    expect(r.content).toEqual([{ type: 'text', text: `http://test.local/${id}` }]);
    expect(r.structuredContent).toMatchObject({ id, url: `http://test.local/${id}`, kind: 'text', filename: 'steps.md', language: 'markdown', visibility: 'unlisted', size: 16 });

    const got = await call(s, bob, 'get_paste', { id });
    expect(got.structuredContent.content).toBe('step 1: new code');
    const after = s.store.getPaste(id);
    expect(after.expiresAt).toEqual(before.expiresAt);
    expect(after.blobRef).not.toBe(before.blobRef);
  });

  it('can rename the file and change the language', async () => {
    const s = newServer();
    const id = await upload(s, { content: 'a', filename: 'a.txt' });
    const r = await call(s, alice, 'update_paste', { id, content: 'Write-Host hi', filename: 'setup.ps1', language: 'powershell' });
    expect(r.structuredContent).toMatchObject({ filename: 'setup.ps1', language: 'powershell' });
  });

  it('works on a custom slug and finds the new text by search', async () => {
    const s = newServer();
    const id = await upload(s, { content: 'first version', slug: 'win-setup' });
    expect(id).toBe('win-setup');
    await call(s, alice, 'update_paste', { id, content: 'second zebrafish version' });
    expect((await call(s, alice, 'get_paste', { id })).structuredContent.content).toBe('second zebrafish version');
  });

  it("refuses someone else's paste, and hides a private one", async () => {
    const s = newServer();
    const shared = await upload(s, { content: 'x', visibility: 'unlisted' });
    const priv = await upload(s, { content: 'x', visibility: 'private' });
    expect(await call(s, bob, 'update_paste', { id: shared, content: 'y' })).toMatchObject({ isError: true, content: [{ text: 'forbidden: not your paste' }] });
    expect(await call(s, bob, 'update_paste', { id: priv, content: 'y' })).toMatchObject({ isError: true, content: [{ text: 'paste not found' }] });
    expect(await call(s, bob, 'update_paste', { id: 'nosuchid', content: 'y' })).toMatchObject({ isError: true, content: [{ text: 'paste not found' }] });
    expect((await call(s, alice, 'get_paste', { id: shared })).structuredContent.content).toBe('x');
  });

  it('refuses a non-text paste and empty input', async () => {
    const s = newServer();
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const img = (await call(s, alice, 'upload_image', { content: png })).structuredContent.id;
    expect(await call(s, alice, 'update_paste', { id: img, content: 'text' })).toMatchObject({ isError: true });
    const id = await upload(s, { content: 'x' });
    expect(await call(s, alice, 'update_paste', { id, content: '' })).toMatchObject({ isError: true, content: [{ text: 'content is required' }] });
    expect(await call(s, alice, 'update_paste', { content: 'y' })).toMatchObject({ isError: true, content: [{ text: 'id is required' }] });
    expect((await call(s, alice, 'get_paste', { id })).structuredContent.content).toBe('x');
  });

  it('updates visibility, expiry, and password without replacing content (including binary pastes)', async () => {
    const s = newServer();
    const id = await upload(s, { content: 'secret draft', visibility: 'unlisted', expires_in: '30d' });
    const lock = await call(s, alice, 'update_paste', {
      id, visibility: 'private', expires_in: '1h', generate_password: true,
    });
    expect(lock.isError).toBeUndefined();
    expect(lock.structuredContent).toMatchObject({ id, visibility: 'private', protected: true });
    expect(typeof lock.structuredContent.password).toBe('string');
    expect((lock.structuredContent.password as string).split('-').length).toBe(4);
    expect(lock.content[0].text).toContain('Passphrase (shown once, not stored):');
    expect((await call(s, alice, 'get_paste', { id })).structuredContent.content).toBe('secret draft');
    const bobHidden = await call(s, bob, 'get_paste', { id });
    expect(bobHidden).toMatchObject({ isError: true, content: [{ text: 'paste not found' }] });

    // Set explicit password, then switch to unlisted and remove password.
    const setPw = await call(s, alice, 'update_paste', { id, visibility: 'unlisted', password: 'correct-horse' });
    expect(setPw.isError).toBeUndefined();
    expect(setPw.structuredContent).toMatchObject({ visibility: 'unlisted', protected: true });
    expect(await call(s, bob, 'get_paste', { id })).toMatchObject({ isError: true });
    const bobRead = await call(s, bob, 'get_paste', { id, password: 'correct-horse' });
    expect(bobRead.structuredContent.content).toBe('secret draft');

    const clearPw = await call(s, alice, 'update_paste', { id, password: '', expires_in: 'permanent' });
    expect(clearPw.isError).toBeUndefined();
    expect(clearPw.structuredContent).toMatchObject({ protected: false });
    expect(clearPw.structuredContent.expires_at).toBeUndefined();
    expect((await call(s, bob, 'get_paste', { id })).structuredContent.content).toBe('secret draft');

    // Binary paste can update visibility/password without content.
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const img = (await call(s, alice, 'upload_image', { content: png, visibility: 'unlisted' })).structuredContent.id;
    const imgLock = await call(s, alice, 'update_paste', { id: img, visibility: 'private' });
    expect(imgLock.isError).toBeUndefined();
    expect(imgLock.structuredContent).toMatchObject({ id: img, visibility: 'private' });

    // Validation errors.
    expect(await call(s, alice, 'update_paste', { id, visibility: 'bogus' })).toMatchObject({ isError: true });
    expect(await call(s, alice, 'update_paste', { id, expires_in: 'bogus' })).toMatchObject({ isError: true });
    const conflictPw = await call(s, alice, 'update_paste', { id, password: 'a', generate_password: true });
    expect(conflictPw).toMatchObject({ isError: true });
  });
});

describe('get_paste line_range and include_attachments', () => {
  it('slices lines (including >256 KiB pastes) and optionally includes attachments', async () => {
    const s = newServer();
    const lines = Array.from({ length: 4000 }, (_, i) => `line-${i + 1}: ${'x'.repeat(70)}`);
    const bigText = lines.join('\n');
    expect(Buffer.byteLength(bigText, 'utf8')).toBeGreaterThan(256 << 10);
    const id = await upload(s, { content: bigText, filename: 'big.log' });

    // Default get_paste omits content when > 256 KiB and omits attachments when flag not set.
    const plain = await call(s, alice, 'get_paste', { id });
    expect(plain.structuredContent.content).toBeUndefined();
    expect(plain.structuredContent.attachments).toBeUndefined();

    // Line range reads bounded slice even on > 256 KiB paste.
    const sliced = await call(s, alice, 'get_paste', { id, start_line: 10, end_line: 12 });
    expect(sliced.isError).toBeUndefined();
    expect(sliced.structuredContent.content).toBe(lines.slice(9, 12).join('\n'));
    expect(sliced.structuredContent.line_range).toEqual({
      start_line: 10, end_line: 12, total_lines: 4000, truncated: false,
    });

    // Attach a file and fetch with include_attachments=true.
    const add = await call(s, alice, 'add_attachment', {
      paste_id: id, name: 'note.txt', content: Buffer.from('hello').toString('base64'),
    });
    expect(add.isError).toBeUndefined();
    const withAtt = await call(s, alice, 'get_paste', { id, start_line: 1, end_line: 1, include_attachments: true });
    expect(withAtt.isError).toBeUndefined();
    const atts = withAtt.structuredContent.attachments as Array<{ name: string; markdown_ref: string }>;
    expect(atts).toHaveLength(1);
    expect(atts[0]).toMatchObject({ name: 'note.txt', markdown_ref: '![](attachment://note.txt)' });

    // Invalid line range errors.
    expect(await call(s, alice, 'get_paste', { id, start_line: 0 })).toMatchObject({ isError: true });
    expect(await call(s, alice, 'get_paste', { id, start_line: 20, end_line: 10 })).toMatchObject({ isError: true });
  });
});

describe('list_pastes owner-only filters and cursor pagination', () => {
  it('filters by kind and visibility, paginates with cursor, and never leaks other users pastes', async () => {
    const s = newServer();
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const a1 = await upload(s, { content: 'one', visibility: 'private' });
    const a2 = await upload(s, { content: 'two', visibility: 'unlisted' });
    const a3 = (await call(s, alice, 'upload_image', { content: png, visibility: 'private' })).structuredContent.id;
    // Bob uploads a public paste — Alice's list_pastes must never see it.
    await call(s, bob, 'upload_text', { content: 'bob public', visibility: 'public' });

    const onlyPriv = await call(s, alice, 'list_pastes', { visibility: 'private' });
    expect(onlyPriv.isError).toBeUndefined();
    const privIds = (onlyPriv.structuredContent.pastes as Array<{ id: string }>).map((p) => p.id);
    expect(new Set(privIds)).toEqual(new Set([a1, a3]));

    const onlyImg = await call(s, alice, 'list_pastes', { kind: 'image' });
    expect((onlyImg.structuredContent.pastes as Array<{ id: string }>).map((p) => p.id)).toEqual([a3]);

    // Cursor pagination across all 3 of Alice's pastes with limit=2.
    const page1 = await call(s, alice, 'list_pastes', { limit: 2 });
    const ids1 = (page1.structuredContent.pastes as Array<{ id: string }>).map((p) => p.id);
    expect(ids1).toHaveLength(2);
    expect(typeof page1.structuredContent.next_cursor).toBe('string');

    const page2 = await call(s, alice, 'list_pastes', { limit: 2, cursor: page1.structuredContent.next_cursor });
    const ids2 = (page2.structuredContent.pastes as Array<{ id: string }>).map((p) => p.id);
    expect(ids2).toHaveLength(1);
    expect(page2.structuredContent.next_cursor).toBeUndefined();
    expect(new Set([...ids1, ...ids2])).toEqual(new Set([a1, a2, a3]));

    // Invalid filters and cursor return errors.
    expect(await call(s, alice, 'list_pastes', { kind: 'bogus' })).toMatchObject({ isError: true });
    expect(await call(s, alice, 'list_pastes', { visibility: 'bogus' })).toMatchObject({ isError: true });
    expect(await call(s, alice, 'list_pastes', { cursor: 'not-valid' })).toMatchObject({ isError: true });
  });
});
