// Speed ratchet (paste#27, after upstream#16). Renders the paste page the way SvelteKit's
// SSR does (the route's loads, then the component) for fixture pastes, and counts the work:
// HTML bytes, elements, the bytes of the data shipped to the browser, and SQLite statements
// per request. Counts, not timings, so CI is stable. Each must stay at or below
// test/perf-budget.json; after an improvement `PERF_RATCHET=1 npx vitest run test/perf-budget.test.ts`
// lowers the budget (it never raises it; raising is a deliberate edit with a reason in the MR).
// Client JS and CSS bytes: scripts/perf-bytes.mjs.
import { readFileSync, writeFileSync } from 'node:fs';
import { stringify } from 'devalue';
import { render } from 'svelte/server';
import { afterAll, describe, expect, it } from 'vitest';
import { newTestApp } from './helpers';
import { anonymous } from '#lib/server/auth/identity.ts';
import type { Store } from '#lib/server/storage/index.ts';
import { load as layoutLoad } from '../src/routes/+layout.server';
import { load as viewLoad } from '../src/routes/[id=pasteid]/+page.server';
import ViewPage from '../src/routes/[id=pasteid]/+page.svelte';

const BUDGET_FILE = new URL('./perf-budget.json', import.meta.url);
type Measured = Record<string, number>;
const measured: Measured = {};

// A 1x1 PNG: attachments' bytes don't matter here, their number does.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

/** Counts every statement the store executes (prepared statements' run/get/all/iterate). */
function countStatements(store: Store): { n: number } {
  const counter = { n: 0 };
  const db = (store as unknown as { db: { prepare: (sql: string) => Record<string, unknown> } }).db;
  const prepare = db.prepare.bind(db);
  db.prepare = (sql: string) => {
    const st = prepare(sql);
    for (const m of ['run', 'get', 'all', 'iterate']) {
      const f = st[m] as ((...a: unknown[]) => unknown) | undefined;
      if (typeof f === 'function') st[m] = (...a: unknown[]) => { counter.n++; return f.apply(st, a); };
    }
    return st;
  };
  return counter;
}

function seed(store: Store) {
  const put = (id: string, body: string | Buffer, extra: Record<string, unknown>) => {
    const w = store.putBlob(id, body);
    store.createPaste({ id, visibility: 'unlisted', ownerId: '', size: Buffer.byteLength(body), blobRef: w.ref, ...extra } as never);
  };
  const code = Array.from({ length: 200 }, (_, i) => `export const value${i} = compute(${i}, "row ${i}"); // line ${i}`).join('\n');
  put('ptext001', code, { kind: 'text', filename: 'code.ts', language: 'ts', contentType: 'text/plain; charset=utf-8' });
  const md = ['# Report', '', 'Intro paragraph with **bold** and `code`.', '', '## Table', '', '| a | b |', '|---|---|', ...Array.from({ length: 20 }, (_, i) => `| ${i} | ${i * i} |`), '', ...[1, 2, 3].map((i) => `![shot ${i}](attachment://shot-${i}.png)`)].join('\n');
  put('pmd00001', md, { kind: 'text', filename: 'report.md', contentType: 'text/plain; charset=utf-8' });
  for (const i of [1, 2, 3]) store.addAttachment('pmd00001', `shot-${i}.png`, 'image/png', PNG);
  const gallery = ['# 200 attachments', '', ...Array.from({ length: 200 }, (_, i) => `![${i}](attachment://img-${String(i + 1).padStart(3, '0')}.png)`)].join('\n\n');
  put('pgal0001', gallery, { kind: 'text', filename: 'gallery.md', contentType: 'text/plain; charset=utf-8' });
  for (let i = 1; i <= 200; i++) store.addAttachment('pgal0001', `img-${String(i).padStart(3, '0')}.png`, 'image/png', PNG);
  put('pimg0001', PNG, { kind: 'image', filename: 'shot.png', contentType: 'image/png' });
}

describe('speed ratchet: the paste page per fixture', () => {
  // test/helpers closes each app after its test: one app per journey.
  async function view(id: string) {
    const app = newTestApp();
    seed(app.store);
    const statements = countStatements(app.store);
    const url = new URL(`http://test.local/${id}`);
    const e = { url, locals: { identity: anonymous() }, params: { id }, request: new Request(url), cookies: { get: () => undefined, set: () => {} }, setHeaders: () => {} };
    const before = statements.n;
    const data = { ...(await layoutLoad(e as never)), ...(await viewLoad(e as never)) };
    const html = render(ViewPage, { props: { data: data as never } }).body;
    return {
      statements: statements.n - before,
      html: Buffer.byteLength(html),
      elements: (html.match(/<[a-zA-Z][a-zA-Z0-9-]*[\s>/]/g) ?? []).length,
      data: Buffer.byteLength(stringify(data)),
    };
  }

  for (const [name, id] of [['text', 'ptext001'], ['markdown', 'pmd00001'], ['gallery200', 'pgal0001'], ['image', 'pimg0001']] as const) {
    it(`${name}: HTML bytes, elements, data bytes, SQL statements`, async () => {
      const m = await view(id);
      for (const [k, v] of Object.entries(m)) measured[`${name}.${k}`] = v;
      const budget = JSON.parse(readFileSync(BUDGET_FILE, 'utf8')) as Measured;
      for (const [k, v] of Object.entries(m)) expect(v, `${name}.${k}`).toBeLessThanOrEqual(budget[`${name}.${k}`]);
    });
  }

  afterAll(() => {
    console.log('measured:', JSON.stringify(measured));
    if (process.env.PERF_RATCHET !== '1') return;
    const budget = JSON.parse(readFileSync(BUDGET_FILE, 'utf8')) as Measured;
    for (const [k, v] of Object.entries(measured)) budget[k] = k in budget ? Math.min(budget[k], v) : v;
    writeFileSync(BUDGET_FILE, JSON.stringify(budget, null, 2) + '\n');
  });
});
