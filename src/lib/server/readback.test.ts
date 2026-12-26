// paste#5: the restore drill's API readback. The served bytes come from a
// fake fetch built over the restored tree, so each test controls exactly what
// "the server" answers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store, KIND_TEXT, VISIBILITY_PRIVATE, VISIBILITY_UNLISTED, VISIBILITY_PUBLIC } from './storage';
import { readBack, selectTargets, spread } from './readback';
import { blobPathFor, attachmentPathFor } from './verify';
import { runVerifyRestore } from './verify-cli';

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function tree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-readback-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = Store.open(dir);
  const refs = new Map<string, string>();
  let t = Date.UTC(2026, 0, 1);
  const paste = (id: string, body: string, visibility = VISIBILITY_PUBLIC, extra: { expiresAt?: Date } = {}) => {
    const w = store.putBlob(id, body);
    refs.set(id, w.ref);
    store.createPaste({
      id, kind: KIND_TEXT, filename: id + '.txt', contentType: 'text/plain', size: w.size, blobRef: w.ref,
      visibility, language: '', ownerId: visibility === VISIBILITY_PRIVATE ? 'u1' : '', ownerName: '',
      createdAt: new Date((t += 60_000)), updatedAt: null, expiresAt: extra.expiresAt ?? null,
    });
  };
  return { dir, store, paste, refs };
}

/** A fake server: serves raw blobs and attachments from the tree, like the public routes. */
function server(dir: string, refs: Map<string, string>, store: Store, tamper: (url: string, b: Buffer) => Buffer | number = (_u, b) => b): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const m = /^\/([^/]+)\/(raw|files\/(.+))$/.exec(url.pathname);
    if (!m) return new Response('nope', { status: 404 });
    const id = decodeURIComponent(m[1]);
    let file: string;
    if (m[2] === 'raw') file = blobPathFor(dir, id, refs.get(id) ?? '');
    else {
      const name = decodeURIComponent(m[3]);
      const a = store.listAttachments(id).find((x) => x.name === name);
      file = attachmentPathFor(dir, id, name, a?.blobRef ?? '');
    }
    if (!fs.existsSync(file)) return new Response('not found', { status: 404 });
    const t = tamper(url.pathname, fs.readFileSync(file));
    return typeof t === 'number' ? new Response('x', { status: t }) : new Response(new Uint8Array(t), { status: 200 });
  }) as typeof fetch;
}

const io = () => {
  const o: string[] = [], e: string[] = [];
  return { o, e, io: { stdout: { write: (s: string) => void o.push(s) }, stderr: { write: (s: string) => void e.push(s) } } };
};

describe('spread', () => {
  it('takes first and last and spaces the rest evenly', () => {
    expect(spread(10, 3)).toEqual([0, 5, 9]);
    expect(spread(3, 20)).toEqual([0, 1, 2]);
    expect(spread(0, 5)).toEqual([]);
    expect(spread(7, 1)).toEqual([0]);
  });
});

describe('selectTargets', () => {
  it('samples only what an anonymous reader can fetch', () => {
    const { dir, store, paste } = tree();
    paste('pub-old', 'one');
    paste('priv', 'two', VISIBILITY_PRIVATE);
    paste('gone', 'three', VISIBILITY_UNLISTED, { expiresAt: new Date(Date.UTC(2026, 0, 2)) });
    paste('unl', 'four', VISIBILITY_UNLISTED);
    paste('pub-new', 'five');
    store.close();
    const sel = selectTargets(dir, [], 20, new Date(Date.UTC(2026, 5, 1)));
    expect(sel.targets.map((t) => t.pasteId)).toEqual(['pub-old', 'unl', 'pub-new']);
  });

  it('a canary that is private, expired or absent is a failure, never a silent skip', () => {
    const { dir, store, paste } = tree();
    paste('priv', 'x', VISIBILITY_PRIVATE);
    store.close();
    const sel = selectTargets(dir, ['priv', 'never-written'], 0);
    expect(sel.targets).toEqual([]);
    expect(sel.unreadableCanaries).toEqual([
      { id: 'priv', why: 'private' },
      { id: 'never-written', why: 'not in the restored database' },
    ]);
  });

  it('reads every attachment of a canary', () => {
    const { dir, store, paste } = tree();
    paste('can', 'canary body', VISIBILITY_UNLISTED);
    store.addAttachment('can', 'a.png', 'image/png', 'aaa');
    store.addAttachment('can', 'b.png', 'image/png', 'bbb');
    store.close();
    const sel = selectTargets(dir, ['can'], 0);
    expect(sel.targets.map((t) => t.name ?? '(body)')).toEqual(['(body)', 'a.png', 'b.png']);
  });
});

describe('readBack', () => {
  it('passes when the server returns the committed bytes, and fails on any difference', async () => {
    const { dir, store, paste, refs } = tree();
    paste('p1', 'hello');
    paste('p2', 'world');
    const sel = selectTargets(dir, [], 5);
    expect((await readBack('http://restored', sel.targets, server(dir, refs, store))).every((r) => r.ok)).toBe(true);

    const flipped = await readBack('http://restored', sel.targets, server(dir, refs, store, (u, b) => (u === '/p2/raw' ? Buffer.from('wOrld') : b)));
    expect(flipped.map((r) => [r.pasteId, r.ok, r.problem])).toEqual([['p1', true, undefined], ['p2', false, expect.stringMatching(/^sha256 /)]]);

    const missing = await readBack('http://restored', sel.targets, server(dir, refs, store, (u, b) => (u === '/p1/raw' ? 404 : b)));
    expect(missing[0]).toMatchObject({ ok: false, status: 404, problem: 'status 404' });
    store.close();
  });
});

describe('verify-restore -api', () => {
  it('exit 0 when files and readback both hold, with the denominators printed', async () => {
    const { dir, store, paste, refs } = tree();
    paste('hist', 'old');
    paste('can', 'canary', VISIBILITY_UNLISTED);
    const c = io();
    expect(await runVerifyRestore(['-api', 'http://restored', '-canary', 'can', dir], c.io, server(dir, refs, store))).toBe(0);
    const text = c.o.join('');
    expect(text).toMatch(/canaries read +1 \(1 named\)/);
    expect(text).toMatch(/historical read +1/);
    expect(text).toMatch(/READBACK FAILURES +0/);
    store.close();
  });

  it('exit 1 when a canary does not read back', async () => {
    const { dir, store, paste, refs } = tree();
    paste('can', 'canary', VISIBILITY_UNLISTED);
    const c = io();
    expect(await runVerifyRestore(['-api', 'http://restored', '-canary', 'can', dir], c.io, server(dir, refs, store, () => 404))).toBe(1);
    expect(c.o.join('')).toMatch(/FAILED +canary +can +status 404/);
    store.close();
  });

  it('exit 1 when the readback read nothing at all', async () => {
    const { dir, store, paste, refs } = tree();
    paste('priv', 'x', VISIBILITY_PRIVATE);
    const c = io();
    expect(await runVerifyRestore(['-api', 'http://restored', dir], c.io, server(dir, refs, store))).toBe(1);
    expect(c.e.join('')).toMatch(/read nothing/);
    store.close();
  });

  it('a canary without -api is a usage error, not a pass', async () => {
    const { dir, store } = tree();
    store.close();
    const c = io();
    expect(await runVerifyRestore(['-canary', 'x', dir], c.io)).toBe(2);
  });
});
