// paste#13: password-protected pastes through the real REST, blob-serve and
// MCP handlers. Every protected route answers 401 (no metadata) without the
// password and the content with it; owner and admins pass; unknown ids and
// inaccessible private pastes keep the byte-identical 404; pastes without a
// password are unchanged.
import { describe, expect, it, vi } from 'vitest';
import { ALICE_U1, call, ident, json, jsonInit, multipartBody, newTestApp } from '../../../../test/helpers';
import { anonymous, type Identity } from '#lib/server/auth/identity.ts';
import { app } from '#lib/server/app.ts';
import { issueUnlock, unlockCookieName } from '#lib/server/password.ts';
import { WORDS } from '#lib/server/wordlist.ts';
import { mcpServer } from '#lib/server/mcp/index.ts';
import type { PasteResp } from './api';

// Each test runs several real scrypt hashes (N=2^15, about 32 MiB each); on a
// loaded CI runner one test took 5.0 s and hit the default limit.
vi.setConfig({ testTimeout: 30_000 });

const TITLE = 'quarterly-secrets.md';
const BODY = '# Launch codes\n\nThe answer is pineapple. ![](attachment://shot.png)\n';
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const PW = 'correct horse battery';
const BOB = ident('u-bob', 'bob');
const ADMIN: Identity = { ...ident('local:local-admin', 'local-admin'), isAdmin: true };


async function seed(extra: Record<string, unknown> = { password: PW }, owner = ALICE_U1): Promise<PasteResp> {
  const res = await call('POST', '/api/pastes', jsonInit({ type: 'text', content: BODY, filename: TITLE, language: 'md', ...extra }, owner));
  expect(res.status, await res.clone().text()).toBe(201);
  const p = await json<PasteResp>(res);
  // An attachment, added by the owner.
  const { body, contentType } = multipartBody([{ name: 'file', filename: 'shot.png', data: PNG, contentType: 'image/png' }]);
  const add = await call('POST', `/api/pastes/${p.id}/files`, { body, headers: { 'Content-Type': contentType }, identity: owner });
  expect(add.status).toBe(201);
  return p;
}

/** Every read surface of a paste: [method, path]. */
const READS = (id: string): string[] => [
  `/api/pastes/${id}`,
  `/api/pastes/${id}/files`,
  `/api/pastes/${id}/rendered`,
  `/${id}/raw`,
  `/${id}/dl`,
  `/${id}/files/shot.png`,
  `/${id}/files/shot.png/raw`,
  `/${id}/files/shot.png/dl`,
];

function noLeak(body: string) {
  expect(body).not.toContain(TITLE);
  expect(body).not.toContain('quarterly');
  expect(body).not.toContain('pineapple');
  expect(body).not.toContain('shot.png');
  expect(body).not.toContain('alice');
  expect(body).not.toContain('text/plain');
}

const unlockCookie = (p: { id: string }) => {
  const row = app().store.getPaste(p.id);
  return `${unlockCookieName(p.id)}=${issueUnlock(app().sessions.secret, row)}`;
};

describe('create', () => {
  it('stores only a hash and reports protected:true, never the password', async () => {
    newTestApp();
    const res = await call('POST', '/api/pastes', jsonInit({ type: 'text', content: 'x', password: PW }, ALICE_U1));
    const text = await res.text();
    expect(res.status).toBe(201);
    expect(text).not.toContain(PW);
    const p = JSON.parse(text) as PasteResp;
    expect(p.protected).toBe(true);
    expect(p.password).toBeUndefined();
    const row = app().store.getPaste(p.id);
    expect(row.passwordHash).toMatch(/^scrypt\$/);
    expect(row.passwordHash).not.toContain(PW);
    expect(row.passwordGenerated).toBe(false);
  });

  it('generate_password returns a four-word passphrase once, and it opens the paste', async () => {
    newTestApp();
    const p = await json<PasteResp>(await call('POST', '/api/pastes', jsonInit({ type: 'text', content: 'x', generate_password: true }, ALICE_U1)));
    expect(p.protected).toBe(true);
    const words = String(p.password).split('-');
    expect(words).toHaveLength(4);
    for (const w of words) expect(WORDS).toContain(w);
    expect(app().store.getPaste(p.id).passwordGenerated).toBe(true);
    // Not echoed again on a read.
    const meta = await call('GET', `/api/pastes/${p.id}`, { identity: ALICE_U1 });
    expect((await json<PasteResp>(meta)).password).toBeUndefined();
    const raw = await call('GET', `/${p.id}/raw`, { headers: { 'X-Paste-Password': p.password! } });
    expect(raw.status).toBe(200);
  });

  it('multipart and raw text take a password from the body / header', async () => {
    newTestApp();
    const mp = multipartBody([{ name: 'content', value: 'mp body' }, { name: 'password', value: PW }]);
    const a = await json<PasteResp>(await call('POST', '/api/pastes', { body: mp.body, headers: { 'Content-Type': mp.contentType }, identity: ALICE_U1 }));
    expect(a.protected).toBe(true);
    const mg = multipartBody([{ name: 'content', value: 'mp body' }, { name: 'generate_password', value: 'true' }]);
    const g = await json<PasteResp>(await call('POST', '/api/pastes', { body: mg.body, headers: { 'Content-Type': mg.contentType }, identity: ALICE_U1 }));
    expect(g.protected && String(g.password).split('-').length).toBe(4);
    const rt = await call('POST', '/api/pastes', { body: 'raw body', headers: { 'Content-Type': 'text/plain', 'X-Paste-Password': PW }, identity: ALICE_U1 });
    const r = await json<PasteResp>(rt);
    expect(r.protected).toBe(true);
    expect((await call('GET', `/${r.id}/raw`)).status).toBe(401);
    expect((await call('GET', `/${r.id}/raw`, { headers: { 'X-Paste-Password': PW } })).status).toBe(200);
  });

  it('refuses a password in the URL, both inputs at once, and a blank password', async () => {
    newTestApp();
    const q = await call('POST', '/api/pastes?password=hunter2', { body: 'x', headers: { 'Content-Type': 'text/plain' }, identity: ALICE_U1 });
    expect(q.status).toBe(400);
    const qt = await q.text();
    expect(qt).toContain('must not be sent in the URL');
    expect(qt).not.toContain('hunter2');
    const both = await call('POST', '/api/pastes', jsonInit({ content: 'x', password: 'a', generate_password: true }, ALICE_U1));
    expect(both.status).toBe(400);
    const blank = await call('POST', '/api/pastes', jsonInit({ content: 'x', password: '   ' }, ALICE_U1));
    expect(blank.status).toBe(400);
    expect(await blank.text()).toContain('blank');
  });

  it('is independent of visibility', async () => {
    newTestApp();
    for (const visibility of ['public', 'unlisted', 'private']) {
      const p = await json<PasteResp>(await call('POST', '/api/pastes', jsonInit({ content: 'v', visibility, password: PW }, ALICE_U1)));
      expect(p.visibility).toBe(visibility);
      expect(p.protected).toBe(true);
    }
  });
});

describe('every read surface', () => {
  it('answers 401 without the password, with nothing about the paste in the body', async () => {
    newTestApp();
    const p = await seed();
    for (const path of READS(p.id)) {
      for (const identity of [anonymous(), BOB]) {
        const res = await call('GET', path, { identity });
        const body = await res.text();
        expect(res.status, path).toBe(401);
        expect(res.headers.get('cache-control'), path).toBe('no-store');
        expect(res.headers.get('www-authenticate'), path).toContain('Paste-Password');
        expect(res.headers.get('content-disposition'), path).toBeNull();
        expect(body.trim(), path).toMatch(/password required/);
        noLeak(body);
      }
    }
  });

  it('a wrong X-Paste-Password is a 401 "invalid password", still without metadata', async () => {
    newTestApp();
    const p = await seed();
    for (const path of READS(p.id)) {
      const res = await call('GET', path, { headers: { 'X-Paste-Password': 'nope' } });
      const body = await res.text();
      expect(res.status, path).toBe(401);
      expect(body, path).toMatch(/invalid password/);
      noLeak(body);
      app().store.guesses.clear();
    }
  });

  it('serves the content with the right X-Paste-Password', async () => {
    newTestApp();
    const p = await seed();
    const h = { headers: { 'X-Paste-Password': PW } };
    for (const path of READS(p.id)) expect((await call('GET', path, h)).status, path).toBe(200);
    expect(await (await call('GET', `/${p.id}/raw`, h)).text()).toBe(BODY);
    const meta = await json<PasteResp>(await call('GET', `/api/pastes/${p.id}`, h));
    expect(meta).toMatchObject({ filename: TITLE, protected: true });
    expect(Buffer.from(await (await call('GET', `/${p.id}/files/shot.png`, h)).arrayBuffer())).toEqual(Buffer.from(PNG));
  });

  it('serves the blob routes with the unlock cookie (embedded media, attachments); the API reads need the header', async () => {
    newTestApp();
    const p = await seed();
    const headers = { cookie: unlockCookie(p) };
    for (const path of READS(p.id).filter((x) => !x.startsWith('/api/'))) {
      expect((await call('GET', path, { headers })).status, path).toBe(200);
    }
    // A cookie for another protected paste does not open this one.
    const other = await seed({ password: 'other' });
    const wrong = { cookie: `${unlockCookieName(p.id)}=${unlockCookie(other).split('=')[1]}` };
    expect((await call('GET', `/${p.id}/raw`, { headers: wrong })).status).toBe(401);
  });

  it('lets the owner and admins in without the password', async () => {
    newTestApp();
    const p = await seed();
    for (const identity of [ALICE_U1, ADMIN]) {
      for (const path of READS(p.id)) expect((await call('GET', path, { identity })).status, path).toBe(200);
    }
  });

  it('decodes a UTF-8 X-Paste-Password', async () => {
    newTestApp();
    const p = await seed({ password: 'crème brûlée' });
    const latin1 = Buffer.from('crème brûlée', 'utf8').toString('latin1');
    expect((await call('GET', `/${p.id}/raw`, { headers: { 'X-Paste-Password': latin1 } })).status).toBe(200);
  });
});

describe('404 stays 404', () => {
  it('unknown ids answer exactly as before', async () => {
    newTestApp();
    const unknown = await call('GET', '/zzzzzzzz/raw');
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toBe('404 page not found\n');
    const meta = await call('GET', '/api/pastes/zzzzzzzz');
    expect(meta.status).toBe(404);
    expect(await meta.text()).toBe('{"error":"paste not found"}\n');
  });

  it('a private protected paste is the same 404 to everyone but its owner', async () => {
    newTestApp();
    const p = await seed({ password: PW, visibility: 'private' });
    for (const [path, unknownPath] of [[`/${p.id}/raw`, '/zzzzzzzz/raw'], [`/${p.id}/files/shot.png`, '/zzzzzzzz/files/shot.png'], [`/api/pastes/${p.id}`, '/api/pastes/zzzzzzzz']]) {
      const want = await call('GET', unknownPath, { identity: BOB });
      const got = await call('GET', path, { identity: BOB, headers: { 'X-Paste-Password': PW } });
      expect(got.status, path).toBe(want.status);
      expect(await got.text(), path).toBe(await want.text());
      expect([...got.headers].sort(), path).toEqual([...want.headers].sort());
    }
    expect((await call('GET', `/${p.id}/raw`, { identity: ALICE_U1 })).status).toBe(200);
  });
});

describe('rate limit', () => {
  it('10 wrong guesses per paste, from any caller, then 429 + Retry-After even for the right password', async () => {
    newTestApp();
    const p = await seed();
    for (let i = 0; i < 10; i++) {
      expect((await call('GET', `/${p.id}/raw`, { headers: { 'X-Paste-Password': 'wrong' + i } })).status).toBe(401);
    }
    const limited = await call('GET', `/${p.id}/raw`, { headers: { 'X-Paste-Password': PW } });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(800);
    noLeak(await limited.text());
    const api = await call('GET', `/api/pastes/${p.id}`, { headers: { 'X-Paste-Password': PW } });
    expect(api.status).toBe(429);
    expect(await api.text()).toMatch(/too many password attempts/);
    // Owner unaffected; the paste's count is shared by every caller (paste#68), so another user waits too.
    expect((await call('GET', `/${p.id}/raw`, { identity: ALICE_U1 })).status).toBe(200);
    expect((await call('GET', `/${p.id}/raw`, { identity: BOB, headers: { 'X-Paste-Password': PW } })).status).toBe(429);
  });
});

describe('pastes without a password', () => {
  it('behave as before, with protected:false', async () => {
    newTestApp();
    const p = await seed({});
    expect(p.protected).toBe(false);
    for (const path of READS(p.id)) expect((await call('GET', path)).status, path).toBe(200);
    expect((await call('GET', `/${p.id}/raw`, { headers: { 'X-Paste-Password': 'whatever' } })).status).toBe(200);
  });
});

describe('owner update', () => {
  it('changes, resets and removes the password; old unlocks stop working', async () => {
    newTestApp();
    const p = await seed();
    const cookie = { cookie: unlockCookie(p) };
    expect((await call('GET', `/${p.id}/raw`, { headers: cookie })).status).toBe(200);

    const ch = await call('PATCH', `/api/pastes/${p.id}`, jsonInit({ password: 'new password' }, ALICE_U1));
    expect(ch.status).toBe(200);
    const chText = await ch.text();
    expect(chText).not.toContain('new password');
    expect(JSON.parse(chText)).toMatchObject({ protected: true, filename: TITLE });
    expect((await call('GET', `/${p.id}/raw`, { headers: cookie })).status).toBe(401);
    expect((await call('GET', `/${p.id}/raw`, { headers: { 'X-Paste-Password': PW } })).status).toBe(401);
    expect((await call('GET', `/${p.id}/raw`, { headers: { 'X-Paste-Password': 'new password' } })).status).toBe(200);

    const reset = await json<PasteResp>(await call('PATCH', `/api/pastes/${p.id}`, jsonInit({ generate_password: true }, ALICE_U1)));
    expect(String(reset.password).split('-')).toHaveLength(4);
    expect(app().store.getPaste(p.id).passwordGenerated).toBe(true);
    expect((await call('GET', `/${p.id}/raw`, { headers: { 'X-Paste-Password': reset.password! } })).status).toBe(200);

    // An unrelated edit keeps the password.
    await call('PATCH', `/api/pastes/${p.id}`, jsonInit({ content: 'edited' }, ALICE_U1));
    expect((await call('GET', `/${p.id}/raw`)).status).toBe(401);

    const rm = await json<PasteResp>(await call('PATCH', `/api/pastes/${p.id}`, jsonInit({ password: '' }, ALICE_U1)));
    expect(rm.protected).toBe(false);
    expect((await call('GET', `/${p.id}/raw`)).status).toBe(200);
  });

  it('only the owner can set a password', async () => {
    newTestApp();
    const p = await seed({});
    const res = await call('PATCH', `/api/pastes/${p.id}`, jsonInit({ password: 'mine now' }, BOB));
    expect(res.status).toBe(403);
    expect(app().store.getPaste(p.id).passwordHash).toBe('');
  });
});

describe('search and lists', () => {
  it('search is strictly owner-only filename/ID metadata (never body, never cross-user)', async () => {
    newTestApp();
    await seed({ password: PW, visibility: 'public' });
    const search = async (q: string, identity: Identity) =>
      (await json<{ pastes: PasteResp[] }>(await call('GET', `/api/search?q=${q}`, { identity }))).pastes;
    expect(await search('pineapple', BOB)).toEqual([]);
    expect(await search('quarterly', BOB)).toEqual([]);
    // Owner never matches body text, only filename or ID, with protected:true preserved.
    expect(await search('pineapple', ALICE_U1)).toEqual([]);
    const byName = await search('quarterly', ALICE_U1);
    expect(byName).toHaveLength(1);
    expect(byName[0].protected).toBe(true);
    // Another public paste created by Alice is also invisible to Bob in /api/search.
    await call(
      'POST',
      '/api/pastes',
      jsonInit({ filename: 'open.txt', content: 'open pineapple', visibility: 'public' }, ALICE_U1),
    );
    expect(await search('open', BOB)).toEqual([]);
    expect(await search('pineapple', BOB)).toEqual([]);
  });

  it('lists report protected per paste', async () => {
    newTestApp();
    const a = await seed();
    const b = await seed({});
    const list = (await json<{ pastes: PasteResp[] }>(await call('GET', '/api/pastes', { identity: ALICE_U1 }))).pastes;
    expect(Object.fromEntries(list.map((p) => [p.id, p.protected]))).toEqual({ [a.id]: true, [b.id]: false });
  });
});

describe('MCP', () => {
  async function tool(identity: Identity, name: string, args: unknown, client = 'mcp-test') {
    const res = await mcpServer().handle(
      new Request('http://test.local/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      identity,
      { client },
    );
    const text = await res.text();
    return { text, result: JSON.parse(text).result };
  }

  it('upload_* take password / generate_password', async () => {
    newTestApp();
    const t = await tool(ALICE_U1, 'upload_text', { content: 'mcp body', filename: TITLE, password: PW });
    expect(t.result.structuredContent.protected).toBe(true);
    expect(t.text).not.toContain(PW);
    // paste#36: the uploader is told the link is useless without its password.
    expect(t.result.content[0].text).toMatch(/Password protected\. Send the password together with this link/);
    const g = await tool(ALICE_U1, 'upload_file', { content: Buffer.from('zz').toString('base64'), filename: 'a.bin', generate_password: true });
    expect(g.result.structuredContent.protected).toBe(true);
    expect(String(g.result.structuredContent.password).split('-')).toHaveLength(4);
    expect(g.result.content[0].text).toContain(g.result.structuredContent.password);
    expect(g.result.content[0].text).toMatch(/Send the password together with this link/);
    const plain = await tool(ALICE_U1, 'upload_text', { content: 'open' });
    expect(plain.result.content[0].text).not.toMatch(/password/i);
    const both = await tool(ALICE_U1, 'upload_text', { content: 'x', password: 'a', generate_password: true });
    expect(both.result.isError).toBe(true);
    const badType = await tool(ALICE_U1, 'upload_text', { content: 'x', generate_password: 'yes' });
    expect(badType.result.isError).toBe(true);
    expect(badType.result.content[0].text).toMatch(/generate_password of type bool/);
  });

  it('get_paste and list_attachments need the password argument; owner and admin do not', async () => {
    newTestApp();
    const p = await seed();
    for (const [name, args] of [['get_paste', { id: p.id }], ['list_attachments', { paste_id: p.id }]] as const) {
      const missing = await tool(BOB, name, args);
      expect(missing.result.isError, name).toBe(true);
      expect(missing.result.content[0].text, name).toMatch(/^password required/);
      noLeak(missing.text);
      const wrong = await tool(BOB, name, { ...args, password: 'nope' });
      expect(wrong.result).toEqual({ content: [{ type: 'text', text: 'invalid password' }], isError: true });
      const right = await tool(BOB, name, { ...args, password: PW });
      expect(right.result.isError, name).toBeUndefined();
      for (const who of [ALICE_U1, ADMIN]) expect((await tool(who, name, args)).result.isError, name).toBeUndefined();
    }
    const got = await tool(BOB, 'get_paste', { id: p.id, password: PW });
    expect(got.result.structuredContent).toMatchObject({ content: BODY, protected: true });
  });

  it('counts wrong MCP guesses too', async () => {
    newTestApp();
    const p = await seed();
    for (let i = 0; i < 10; i++) await tool(BOB, 'get_paste', { id: p.id, password: 'x' + i }, 'u:u-bob');
    const r = await tool(BOB, 'get_paste', { id: p.id, password: PW }, 'u:u-bob');
    expect(r.result.content[0].text).toMatch(/^too many password attempts; retry in \d+ seconds$/);
  });

  it('unknown and private ids keep "paste not found"', async () => {
    newTestApp();
    const p = await seed({ password: PW, visibility: 'private' });
    expect((await tool(BOB, 'get_paste', { id: p.id, password: PW })).result.content[0].text).toBe('paste not found');
    expect((await tool(BOB, 'get_paste', { id: 'zzzzzzzz' })).result.content[0].text).toBe('paste not found');
  });
});
