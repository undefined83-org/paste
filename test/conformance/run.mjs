#!/usr/bin/env node
// Start a paste server on a fresh DATA_DIR and run the conformance suite
// against it.
//
//   node test/conformance/run.mjs --target go [--record]   Go reference (needs Go)
//   node test/conformance/run.mjs --target ts              SvelteKit build (npm run build first)
//   node test/conformance/run.mjs --target url --base-url http://host:port --admin-token T
//
// --record rewrites golden/ from the responses; only do that against Go.
// --keep leaves the data directory in place and prints its path.
//
// The server runs with OAuth "configured" (fake GitLab credentials, never
// contacted) so every auth gate is live. TypeScript gets a synthetic permanent
// admin token through the CLI; Go uses PASTE_ADMIN_BOOTSTRAP_TOKEN.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(import.meta.url), '../../..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const target = opt('target') ?? 'ts';
const record = flag('record');

function freePort() {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });
}

async function waitHealthy(base, child) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) throw new Error(`server exited with ${child.exitCode}`);
    try {
      const r = await fetch(base + '/healthz');
      if (r.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server did not become healthy within 90s');
}

let child = null;
let dataDir = null;
let base = opt('base-url');
let adminToken = opt('admin-token');

if (target !== 'url') {
  const port = await freePort();
  dataDir = mkdtempSync(join(tmpdir(), 'paste-conformance-'));
  base = `http://127.0.0.1:${port}`;
  adminToken = randomBytes(24).toString('hex');
  const env = {
    ...process.env,
    TZ: 'UTC',
    DATA_DIR: dataDir,
    PUBLIC_URL: base,
    LISTEN: `127.0.0.1:${port}`,
    SESSION_SECRET: 'conformance-session-secret-0123456789abcdef',
    GITLAB_URL: 'https://gitlab.example.invalid',
    GITLAB_CLIENT_ID: 'conformance-client',
    GITLAB_CLIENT_SECRET: 'conformance-secret',
    PASTE_ADMIN_BOOTSTRAP_TOKEN: adminToken,
    MAX_BODY_BYTES: '52428800',
    DEFAULT_EXPIRY: '168h',
  };
  if (target === 'go') {
    const binDir = mkdtempSync(join(tmpdir(), 'paste-conformance-bin-'));
    const bin = join(binDir, 'paste');
    const b = spawnSync('go', ['build', '-tags', 'sqlite_fts5', '-o', bin, './cmd/server'], { cwd: root, stdio: 'inherit' });
    if (b.status !== 0) process.exit(2);
    // Go's mime package lets /etc/apache2/mime.types (present on macOS)
    // override its builtin table; the production alpine image has no such
    // file. Hide it so the goldens match production.
    const cmd = process.platform === 'darwin'
      ? ['sandbox-exec', ['-p', '(version 1)(allow default)(deny file-read* (literal "/private/etc/apache2/mime.types") (literal "/etc/apache2/mime.types"))', bin]]
      : [bin, []];
    child = spawn(cmd[0], cmd[1], { cwd: dataDir, env, stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('exit', () => rmSync(binDir, { recursive: true, force: true }));
  } else if (target === 'ts') {
    // Provision the synthetic operator with a permanent token through the real CLI.
    // A default-lived parent cannot mint another default-lived child later in time.
    for (const cliArgs of [
      ['bootstrap-admin', '--data-dir', dataDir, '--username', 'local-admin'],
      ['mint-token', '--data-dir', dataDir, '--user', 'local:local-admin', '--expires-at', 'never'],
    ]) {
      const seed = spawnSync(process.execPath, ['build/scripts/admin.js', ...cliArgs], { cwd: root, env, encoding: 'utf8' });
      if (seed.status !== 0) {
        console.error('conformance admin provisioning failed:', seed.stderr);
        process.exit(2);
      }
      if (cliArgs[0] === 'mint-token') adminToken = seed.stdout.trim();
    }
    env.PASTE_ADMIN_BOOTSTRAP_TOKEN = '';
    // Same launcher as the container image: it maps LISTEN/PUBLIC_URL onto
    // adapter-node's HOST/PORT/ORIGIN.
    delete env.PORT;
    delete env.HOST;
    delete env.ORIGIN;
    child = spawn(process.execPath, ['scripts/start.js'], { cwd: root, env, stdio: ['ignore', 'inherit', 'inherit'] });
  } else {
    console.error(`unknown --target ${target}`);
    process.exit(2);
  }
}

let status = 1;
try {
  await waitHealthy(base, child);
  const r = spawnSync('npx', ['vitest', 'run', 'test/conformance', '--maxWorkers=2'], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, CONFORMANCE_BASE_URL: base, CONFORMANCE_ADMIN_TOKEN: adminToken, CONFORMANCE_RECORD: record ? '1' : '' },
  });
  status = r.status ?? 1;
} catch (e) {
  console.error(e.message);
} finally {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 500));
  }
  if (dataDir) {
    if (flag('keep')) console.log(`data dir kept at ${dataDir}`);
    else rmSync(dataDir, { recursive: true, force: true });
  }
}
process.exit(status);
