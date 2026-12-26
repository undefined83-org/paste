// Client bytes ratchet (paste#27): the JS and CSS the browser loads, from the build
// output, must stay at or below test/perf-budget.json. Run after `npm run build`:
//   node scripts/perf-bytes.mjs            check (CI, test job)
//   node scripts/perf-bytes.mjs --ratchet  lower the budget after an improvement (never raises)
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { brotliCompressSync } from 'node:zlib';

const ROOT = new URL('../build/client/_app/immutable/', import.meta.url).pathname;
const BUDGET = new URL('../test/perf-budget.json', import.meta.url);
const files = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
const all = files(ROOT);
const bytes = (fs, br) => fs.reduce((n, f) => n + (br ? brotliCompressSync(readFileSync(f)).length : statSync(f).size), 0);
const sum = (ext, br) => bytes(all.filter((f) => f.endsWith(ext)), br);
// CSS: the global public/static/app.css every page links, plus every stylesheet the build emits
// (route- and component-scoped CSS, loaded only by the pages that import it), so moving rules
// out of app.css never takes them out of the budget.
const appCss = new URL('../public/static/app.css', import.meta.url).pathname;
const cssFiles = [appCss, new URL('../public/static/live.css', import.meta.url).pathname, ...all.filter((f) => f.endsWith('.css'))];
// What every page loads before its own code: the client entry and the chunks it imports
// statically. A feature's code must not land here unless every page needs it.
const entry = new Set();
const walk = (f) => {
  if (entry.has(f)) return;
  entry.add(f);
  for (const m of readFileSync(f, 'utf8').matchAll(/(?:\bfrom|\bimport)\s*["']([^"']+\.js)["']/g)) if (m[1].startsWith('.')) walk(resolve(dirname(f), m[1]));
};
for (const f of all) if (f.startsWith(join(ROOT, 'entry')) && f.endsWith('.js')) walk(f);
const measured = {
  'client.js.bytes': sum('.js', false),
  'client.js.brotli': sum('.js', true),
  'client.css.bytes': bytes(cssFiles, false),
  'client.css.brotli': bytes(cssFiles, true),
  'client.entry.js.bytes': bytes([...entry], false),
  'client.entry.js.brotli': bytes([...entry], true),
};
const budget = JSON.parse(readFileSync(BUDGET, 'utf8'));
console.log('client bytes:', JSON.stringify(measured));
if (process.argv.includes('--ratchet')) {
  for (const [k, v] of Object.entries(measured)) budget[k] = k in budget ? Math.min(budget[k], v) : v;
  writeFileSync(BUDGET, JSON.stringify(budget, null, 2) + '\n');
} else {
  // 0.5% slack: a build on another machine may differ by a few bytes; a regression won't.
  const over = Object.entries(measured).filter(([k, v]) => !(k in budget) || v > budget[k] * 1.005);
  if (over.length) {
    console.error(`over budget: ${over.map(([k, v]) => `${k} ${v} > ${budget[k] ?? 'missing'}`).join(', ')}`);
    process.exit(1);
  }
}
