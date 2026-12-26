// Real Chromium, built app, fresh SQLite + filesystem. Synthetic fixtures only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { chromium, firefox } from 'playwright';

const socket = createServer();
await new Promise(r => socket.listen(0, '127.0.0.1', r));
const port = socket.address().port;
await new Promise(r => socket.close(r));
const base = `http://127.0.0.1:${port}`;
const data = mkdtempSync(join(tmpdir(), 'paste43-browser-'));
const token = randomBytes(24).toString('hex');
const env = { ...process.env, HOST: '127.0.0.1', PORT: String(port), ORIGIN: base, PUBLIC_URL: base, DATA_DIR: data, SESSION_SECRET: 'synthetic-live-pages-browser-secret-000000', GITLAB_CLIENT_ID: 'synthetic', GITLAB_CLIENT_SECRET: 'synthetic', PASTE_ADMIN_BOOTSTRAP_TOKEN: token };
const server = spawn(process.execPath, ['build/index.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
server.stdout.on('data', b => output += b); server.stderr.on('data', b => output += b);
let browser;
let passed = 0;
const rule = name => { passed++; console.log(`PASS ${name}`); };
const html = body => `<!doctype html><html><head><title>Synthetic page</title><style>body{font:16px system-ui;margin:0;padding:24px;color:#222}button{padding:10px}h2{margin-top:0}</style></head><body>${body}</body></html>`;
const sample = html('<h2>Retry budget</h2><button id="counter" onclick="this.textContent=Number(this.textContent)+1">0</button>');
const rpc = async (path, body, auth = token, method = 'POST') => {
  const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` }, body: JSON.stringify(body) });
  assert.ok(r.ok, `${path}: ${r.status} ${await r.clone().text()}`); return r.json();
};
const create = body => rpc('/api/pastes', { content: sample, live: true, ...body });
try {
  for (let i = 0; i < 200; i++) {
    if (server.exitCode !== null) throw new Error(output);
    try { if ((await fetch(base + '/healthz')).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  browser = await (process.env.PLAYWRIGHT_BROWSER === 'firefox' ? firefox : chromium).launch(process.env.PLAYWRIGHT_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE } : process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {});
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, extraHTTPHeaders: { Authorization: `Bearer ${token}` } });
  await ctx.addCookies([{ name: 'synthetic_parent', value: 'cookie-secret', url: base }]);
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  const p = await create();
  await page.goto(`${base}/${p.id}`);
  const frame = page.frameLocator('.lp-frame');
  await frame.locator('#counter').click();
  assert.equal(await frame.locator('#counter').innerText(), '1');
  await page.waitForFunction(() => Number(document.querySelector('.lp-frame')?.height) !== 480);
  assert.match(await page.locator('.article-eyebrow').innerText(), /live page/i);
  rule('rule-interactive: scripts and controls work');
  const inside = page.frames().find(f => f.url().includes('/page'));
  const isolated = await inside.evaluate(async () => {
    const result = {};
    for (const [name, read] of Object.entries({ cookie: () => document.cookie, parent: () => parent.document.cookie, storage: () => localStorage.length })) {
      try { result[name] = read(); } catch { result[name] = 'blocked'; }
    }
    result.origin = self.origin;
    try { await fetch('/api/me', { credentials: 'include' }); result.api = 'read'; } catch { result.api = 'blocked'; }
    try { await fetch('https://example.invalid', { mode: 'no-cors' }); result.network = 'sent'; } catch { result.network = 'blocked'; }
    try { top.location.href = 'about:blank'; result.top = 'left'; } catch { result.top = 'blocked'; }
    return result;
  });
  assert.deepEqual(isolated, { cookie: 'blocked', parent: 'blocked', storage: 'blocked', origin: 'null', api: 'blocked', network: 'blocked', top: 'blocked' });
  assert.equal(await page.evaluate(() => document.cookie), 'synthetic_parent=cookie-secret');
  rule('rule-real-browser-isolation: opaque frame cannot read cookies, parent or storage, call app API, send network or navigate top');
  const before = await page.locator('.lp-frame').getAttribute('height');
  await page.evaluate(() => window.postMessage({ pastePage: 1, t: 'size', h: 7777 }, '*'));
  await page.waitForTimeout(80);
  assert.equal(await page.locator('.lp-frame').getAttribute('height'), before);
  await inside.evaluate(() => parent.postMessage({ pastePage: 1, t: 'size', h: 1e20 }, '*'));
  await page.waitForFunction(() => document.querySelector('.lp-frame')?.height === '8000');
  await inside.evaluate(() => parent.postMessage({ pastePage: 1, t: 'size', h: -12 }, '*'));
  await page.waitForFunction(() => document.querySelector('.lp-frame')?.height === '176');
  rule('rule-window-and-height: foreign window ignored, real frame heights clamped');
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  assert.equal(await page.locator('iframe').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Source', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.ok((await page.locator('.lp-stage pre').innerText()).includes('Retry budget'));
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  assert.equal(await frame.locator('#counter').innerText(), '0');
  rule('rule-source-unmounts: Source destroys iframe; switching back starts fresh');
  await page.screenshot({ path: '/tmp/paste43-desktop.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: '/tmp/paste43-narrow.png' });
  const gap = await page.evaluate(() => { const f = document.querySelector('.lp-frame').getBoundingClientRect(), s = document.querySelector('.lp-spine').getBoundingClientRect(); return s.left - f.right; });
  assert.equal(gap, 0);
  assert.equal(await page.locator('.lp-spine button').count(), 1);
  rule('rule-spine: one control, outside the page at narrow viewport');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${base}/${p.id}/page`);
  const top = await page.evaluate(() => { try { document.cookie; return 'read'; } catch { return self.origin; } });
  assert.equal(top, 'null');
  const direct = await fetch(`${base}/${p.id}/page`);
  assert.ok(direct.headers.get('content-security-policy').includes('sandbox allow-scripts'));
  assert.equal(direct.headers.has('set-cookie'), false);
  rule('rule-top-level-sandbox: direct URL cannot read app cookies');

  const md = await create({ content: `# Synthetic report\n\n\`\`\`html live\n${sample}\n\`\`\`\n\nBetween\n\n\`\`\`html live\n${sample}\n\`\`\``, language: 'md' });
  await page.goto(`${base}/${md.id}`);
  await page.frameLocator('.lp-frame').first().locator('#counter').waitFor();
  assert.equal(await page.locator('iframe').count(), 2);
  await page.locator('.lp-src').first().click();
  assert.equal(await page.locator('iframe').count(), 1);
  await page.frameLocator('.lp-frame').locator('#counter').click();
  assert.equal(await page.frameLocator('.lp-frame').locator('#counter').innerText(), '1');
  rule('rule-per-block-source: Markdown blocks switch independently');

  const blank = await create({ content: html('') });
  await page.goto(`${base}/${blank.id}`);
  await page.getByText('Page is blank', { exact: true }).waitFor();
  assert.equal(await page.locator('iframe').count(), 0);
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByText('Page is blank', { exact: true }).waitFor();
  for (const event of ['DOMContentLoaded', 'load']) {
    const late = await create({ content: html(`<script>addEventListener('${event}',()=>document.body.innerHTML='<button id=late>Late</button>')</script>`) });
    await page.goto(`${base}/${late.id}`);
    await page.frameLocator('.lp-frame').locator('#late').waitFor();
    await page.waitForTimeout(300);
    assert.equal(await page.getByText('Page is blank', { exact: true }).count(), 0);
  }
  const left = await create({ content: html('<p>Leaving</p><script>setTimeout(()=>location.href="about:blank",300)</script>') });
  await page.goto(`${base}/${left.id}`);
  await page.getByText('Page tried to leave', { exact: true }).waitFor();
  assert.equal(await page.locator('iframe').count(), 0);
  rule('rule-failures: blank and navigation unmount and offer Try again');

  const off = await create({ live: false });
  await page.goto(`${base}/${off.id}`);
  await page.getByRole('button', { name: 'Run as page', exact: true }).click();
  await page.frameLocator('iframe').locator('#counter').waitFor();
  rule('rule-owner-wake: dormant strip saves the per-paste opt-in');
  await page.goto(`${base}/${p.id}/edit`);
  assert.equal(await page.getByRole('switch', { name: 'Run as a page' }).isChecked(), true);
  await page.getByRole('switch', { name: 'Run as a page' }).uncheck({ force: true });
  await page.getByRole('button', { name: /^Save changes/ }).first().click();
  await page.waitForURL(`${base}/${p.id}`);
  assert.equal(await page.locator('iframe').count(), 0);
  rule('rule-edit: saved switch off returns source');

  await page.goto(`${base}/`);
  await page.locator('[name=content]').fill(sample);
  await page.getByRole('switch', { name: 'Run as a page' }).check({ force: true });
  await page.locator('[data-view-mode=preview]').first().click();
  await page.frameLocator('iframe').locator('#counter').click();
  assert.equal(await page.frameLocator('iframe').locator('#counter').innerText(), '1');
  const previewIsolation = await page.frames().find(f => f.url() === 'about:srcdoc').evaluate(async () => { try { await fetch('/api/me'); return 'read'; } catch { return 'blocked'; } });
  assert.equal(previewIsolation, 'blocked');
  rule('rule-preview: unsaved HTML interactive and isolated');

  await page.goto(`${base}/moderate`);
  let release;
  const held = new Promise(done => { release = done; });
  await page.route('**/moderate/live-pages', async r => { await held; await r.continue(); });
  const siteSwitch = page.getByRole('switch', { name: 'Run HTML pages', exact: true });
  await siteSwitch.uncheck({ force: true });
  assert.equal(await siteSwitch.isDisabled(), true);
  release();
  await page.waitForFunction(() => !document.querySelector('.lp-switch input').disabled);
  await page.unroute('**/moderate/live-pages');
  await page.waitForLoadState('networkidle');
  assert.equal((await fetch(`${base}/${md.id}/page?block=0`)).status, 404);
  await page.goto(`${base}/${md.id}`);
  assert.equal(await page.locator('iframe').count(), 0);
  await page.goto(`${base}/${md.id}/edit`);
  assert.equal(await page.getByRole('switch', { name: 'Run as a page' }).isDisabled(), true);
  await page.goto(`${base}/`);
  assert.equal(await page.getByRole('switch', { name: 'Run as a page' }).isDisabled(), true);
  await page.goto(`${base}/moderate`);
  await page.getByRole('switch', { name: 'Run HTML pages', exact: true }).check({ force: true });
  await page.waitForLoadState('networkidle');
  await page.goto(`${base}/${md.id}`);
  await page.frameLocator('.lp-frame').first().locator('#counter').waitFor();
  assert.equal(await page.locator('iframe').count(), 2);
  rule('rule-site-switch: routes, viewers and editors off; saved live flags restored on');

  const protectedPaste = await create({ password: 'synthetic-secret' });
  const guest = await browser.newContext();
  const guestPage = await guest.newPage();
  await guestPage.goto(`${base}/${protectedPaste.id}`);
  assert.equal(await guestPage.locator('iframe').count(), 0);
  assert.equal((await fetch(`${base}/${protectedPaste.id}/page`)).status, 401);
  await guestPage.locator('input[type=password]').fill('synthetic-secret');
  await guestPage.getByRole('button', { name: 'Unlock', exact: true }).click();
  await guestPage.frameLocator('iframe').locator('#counter').waitFor();
  const privatePaste = await create({ visibility: 'private' });
  const privateResponse = await fetch(`${base}/${privatePaste.id}/page`);
  const missingResponse = await fetch(`${base}/missing43/page`);
  assert.equal(privateResponse.status, missingResponse.status);
  assert.equal(await privateResponse.text(), await missingResponse.text());
  await guestPage.goto(`${base}/${off.id}`);
  assert.equal(await guestPage.locator('.lp-wake').count(), 0);
  rule('rule-locked-private-visitor: gate hides frames; unlock runs; private equals missing; wake owner-only');
  await guest.close();
  // paste#66: the owner's Password menu is a modal <dialog>: focus moves in, the page behind is
  // inert, Escape closes it and focus goes back to the Password button.
  const owned = await create({ live: false, content: '# Notes\n' });
  await page.goto(`${base}/${owned.id}`);
  const pwButton = page.locator('.pw-pop-anchor > button');
  await pwButton.click();
  const pwDialog = page.locator('dialog.pw-pop');
  await pwDialog.waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => document.querySelector('dialog.pw-pop')?.contains(document.activeElement)), true);
  for (let i = 0; i < 6; i++) await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.querySelector('dialog.pw-pop')?.contains(document.activeElement)), true);
  const below = await pwButton.boundingBox(), box = await pwDialog.boundingBox();
  assert.ok(box.y >= below.y + below.height && box.y <= below.y + below.height + 12, `menu sits under the button: ${JSON.stringify({ below, box })}`);
  await page.keyboard.press('Escape');
  await pwDialog.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement?.closest('.pw-pop-anchor') !== null && document.activeElement?.tagName), 'BUTTON');
  await pwButton.click();
  await pwDialog.waitFor({ state: 'visible' });
  await page.mouse.click(5, 880);
  await pwDialog.waitFor({ state: 'hidden' });
  rule('rule-password-dialog: modal, focus in and back, Escape and outside click close it');
  // paste#66 step 2: the attachments chip is a disclosure of links (no menu role), and the
  // viewer's filmstrip is plain buttons with aria-current (no listbox role).
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  for (const name of ['one.png', 'two.png']) {
    const form = new FormData();
    form.append('file', new Blob([png], { type: 'image/png' }), name);
    const r = await fetch(`${base}/api/pastes/${owned.id}/files`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
    assert.ok(r.ok, `upload ${name}: ${r.status} ${await r.text()}`);
  }
  await page.goto(`${base}/${owned.id}`);
  assert.equal(await page.locator('[role="menu"], [role="listbox"], [role="option"]').count(), 0);
  const chip = page.locator('[data-attachments-chip]');
  const pop = page.locator('.attachments-pop');
  const inPop = () => page.evaluate(() => document.activeElement?.closest('.attachments-pop') !== null);
  const settledHidden = () => page.waitForFunction(() => getComputedStyle(document.querySelector('.attachments-pop')).visibility === 'hidden');
  // Closed: Tab from the chip skips the panel's links.
  await chip.focus();
  await settledHidden();
  await page.keyboard.press('Tab');
  assert.equal(await inPop(), false);
  // Enter opens; Tab reaches the links; Escape closes, returns focus and hides the panel.
  await chip.focus();
  await page.keyboard.press('Enter');
  assert.equal(await chip.getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Tab');
  assert.equal(await inPop(), true);
  await page.keyboard.press('Escape');
  assert.equal(await chip.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-attachments-chip')), true);
  await settledHidden();
  await page.keyboard.press('Tab'); // even mid-fade the panel is inert
  assert.equal(await inPop(), false);
  // Space opens too; a click outside closes.
  await chip.focus();
  await page.keyboard.press('Space');
  assert.equal(await chip.getAttribute('aria-expanded'), 'true');
  await page.mouse.click(5, 880);
  assert.equal(await chip.getAttribute('aria-expanded'), 'false');
  await settledHidden();
  // Hover previews it; Escape dismisses it under a resting pointer, and it stays shut until the pointer leaves.
  await chip.hover();
  assert.equal(await chip.getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Escape');
  assert.equal(await chip.getAttribute('aria-expanded'), 'false');
  await settledHidden();
  await page.mouse.move(5, 880);
  await chip.hover();
  assert.equal(await chip.getAttribute('aria-expanded'), 'true');
  // Open the first image from the panel with the keyboard.
  await page.mouse.move(5, 880);
  await chip.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  const strip = page.getByRole('group', { name: 'All images and videos' });
  await strip.waitFor({ state: 'visible' });
  assert.equal(await page.locator('[role="listbox"], [role="option"]').count(), 0);
  const thumbs = strip.getByRole('button');
  assert.deepEqual(await thumbs.evaluateAll(b => b.map(x => x.getAttribute('aria-current'))), ['true', null]);
  await thumbs.first().focus();
  await page.keyboard.press('Tab'); // sequential order reaches the next thumbnail
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'two.png');
  await page.keyboard.press('Enter');
  assert.deepEqual(await thumbs.evaluateAll(b => b.map(x => x.getAttribute('aria-current'))), [null, 'true']);
  await page.keyboard.press('Escape');
  // Phone width: the panel is hidden, so the chip jumps to the attachments strip and never claims to expand.
  await page.setViewportSize({ width: 390, height: 844 });
  // This short paste may not scroll at all, so record the jump itself.
  await page.evaluate(() => { document.getElementById('attachments').scrollIntoView = () => { window.__jumped = true; }; });
  await chip.click();
  assert.equal(await chip.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.evaluate(() => window.__jumped), true);
  await page.setViewportSize({ width: 1280, height: 900 });
  rule('rule-attachments-disclosure: one state for shown, Tab and aria-expanded; Escape, outside click, hover, phone jump; filmstrip buttons');
  assert.deepEqual(errors, []);
  await ctx.close();
  console.log(`${passed} browser rules passed`);
} catch (e) { console.error(output.slice(-3000)); throw e; }
finally { await browser?.close(); server.kill('SIGTERM'); await new Promise(r => server.once('exit', r)); rmSync(data, { recursive: true, force: true }); }
