// Remove one protection at a time. A named rule must fail, then restore exact bytes.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
const csp = 'src/lib/server/live-document.ts';
const route = 'src/lib/server/api/live.ts';
const mutants = [
  ['iframe sandbox', 'src/lib/components/LivePage.svelte', 'sandbox="allow-scripts"', '', 'rule-opaque-frame'],
  ['iframe referrer', 'src/lib/components/LivePage.svelte', 'referrerpolicy="no-referrer"', '', 'rule-opaque-frame'],
  ['header sandbox', csp, 'sandbox allow-scripts; ', '', 'rule-top-level-CSP'],
  ['default network denial', csp, "default-src 'none'; ", '', 'rule-top-level-CSP'],
  ['connection denial', csp, "connect-src 'none'; ", '', 'rule-top-level-CSP'],
  ['form denial', csp, "form-action 'none'; ", '', 'rule-top-level-CSP'],
  ['base URI denial', csp, "base-uri 'none'; ", '', 'rule-top-level-CSP'],
  ['ancestor restriction', csp, "; frame-ancestors 'self'", '', 'rule-top-level-CSP'],
  ['image allowlist', csp, 'img-src data:; ', '', 'rule-top-level-CSP'],
  ['nosniff', route, "    'X-Content-Type-Options': 'nosniff',", '', 'rule-top-level-CSP'],
  ['referrer header', route, "    'Referrer-Policy': 'no-referrer',", '', 'rule-top-level-CSP'],
  ['cookie prohibition', route, "    'Cache-Control': 'no-store',", "    'Cache-Control': 'no-store', 'Set-Cookie': 'synthetic=bad',", 'rule-top-level-CSP'],
  ['preview CSP', csp, '<meta http-equiv="Content-Security-Policy" content="${meta}">', '', 'rule-preview-policy'],
  ['session upgrade prohibition', 'src/lib/server/pipeline.ts', "/\\/page$/.test(resolvedPath) ? undefined : event.cookies", 'event.cookies', 'rule-no-session-upgrade'],
  ['private gate', route, "if (!canAccess(p, identity.userId) || (!hasScope(identity, 'read') && p.visibility === 'private')) return httpNotFound();", '', 'rule-view-gate'],
  ['password gate', route, '  if (!g.ok) return deniedText(g);', '', 'rule-view-gate'],
  ['route size limit', route, ' || p.size > LIVE_CAP', '', 'rule-document-and-byte-cap'],
  ['whole document requirement', 'src/lib/live.ts', "return new TextEncoder().encode(source).length <= LIVE_CAP &&", 'return true ||', 'rule-document-and-byte-cap'],
  ['window identity', 'src/lib/client/live.ts', 'event.source !== frameWindow || ', '', 'rule-window-identity-and-height'],
  ['height ceiling', 'src/lib/client/live.ts', 'Math.min(MAX_PAGE_HEIGHT, Math.max(MIN_PAGE_HEIGHT, Math.ceil(value)))', 'Math.max(MIN_PAGE_HEIGHT, Math.ceil(value))', 'rule-window-identity-and-height'],
  ['height floor', 'src/lib/client/live.ts', 'Math.min(MAX_PAGE_HEIGHT, Math.max(MIN_PAGE_HEIGHT, Math.ceil(value)))', 'Math.min(MAX_PAGE_HEIGHT, Math.ceil(value))', 'rule-window-identity-and-height'],
  ['raw sandbox', 'src/lib/server/api/raw.ts', "'sandbox'", "'sandbox allow-scripts'", 'rule-inert-raw'],
  ['raw plain type', 'src/lib/server/api/raw.ts', "'text/plain; charset=utf-8'", "'text/html; charset=utf-8'", 'rule-inert-raw'],
  ['raw keeps active type', 'src/lib/server/api/raw.ts', "!keepsTypeOnRaw(headers['Content-Type'])", "headers['Content-Type'].startsWith('text/plain')", 'rule-inert-raw'],
  ['nested fences stay code', 'src/lib/server/render.ts', 'topLevel.has(token) && ', '', 'rule-fences'],
  ['probe waits for load', csp, 'e.data?.pasteProbe===1&&done', 'e.data?.pasteProbe===1', 'rule-ready-handshake'],
  ['paste opt-in', route, ' || !p.live', '', 'rule-opt-in'],
  ['site route switch', route, '!store.livePagesEnabled() || ', '', 'rule-site-kill-switch'],
  ['admin gate', 'src/lib/server/gate.ts', "[['POST'], '/moderate/live-pages', 'admin']", "[['POST'], '/moderate/live-pages', 'public']", 'rule-admin-write-and-CSRF'],
  ['cross-site form gate', 'src/lib/server/pipeline.ts', 'const originError = crossSiteForm(event, a.config.publicUrl);', 'const originError = null;', 'rule-admin-write-and-CSRF'],
  ['old pastes default off', 'src/lib/server/storage/live-migration.ts', 'live INTEGER NOT NULL DEFAULT 0', 'live INTEGER NOT NULL DEFAULT 1', 'rule-reversible-schema'],
];
let killed = 0;
for (const [name, file, from, to, rule] of mutants) {
  const original = readFileSync(file, 'utf8');
  assert.ok(original.includes(from), `mutation target missing: ${name}`);
  try {
    writeFileSync(file, original.split(from).join(to));
    const r = spawnSync('npm', ['test', '--', '--maxWorkers=2', 'src/lib/server/live.test.ts', '-t', rule], { encoding: 'utf8', timeout: 60000, maxBuffer: 2 << 20 });
    const output = r.stdout + r.stderr;
    // Compilation/import failures do not prove a security assertion caught the mutation.
    assert.ok(r.status !== 0 && /Tests\s+\d+ failed/.test(output) && /FAIL\s+src\/lib\/server\/live.test.ts/.test(output), `SURVIVED or invalid: ${name}\n${output.slice(-3000)}`);
    killed++;
    console.log(`KILLED ${name} -> ${rule}`);
  } finally { writeFileSync(file, original); }
}
console.log(`${killed}/${mutants.length} security mutations killed; every source restored`);
