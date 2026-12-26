// scripts/paste-token-runner.mjs against the real request pipeline: an unattended run mints,
// hands the token only to the custody program, resumes an interrupted generation, and retires
// the previous token only after an adoption receipt and the overlap, printing no value.
import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callPipeline, newTestApp } from './helpers';
import { newToken } from '../src/lib/server/id';
import { createAPIToken, hashToken } from '../src/lib/server/auth/token';
import lockfile from 'proper-lockfile';
import { MIN_OVERLAP_MS } from '../scripts/rotate-own-token.mjs';
import { runOnce, runHook, hookOutcome, readState, writeState, RunnerError, RECONCILE_GRACE_MS } from '../scripts/paste-token-runner.mjs';

const base = 'http://test.local';
type Hook = (path: string, method: string, res: Response) => Response | Promise<Response>;

function pipelineFetch(opts: { skewMs?: number; hook?: Hook } = {}) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? 'GET';
    let res = await callPipeline(method, url.pathname + url.search, {
      headers: init?.headers as Record<string, string>,
      body: (init?.body as string | undefined) ?? null,
    });
    if (opts.hook) res = await opts.hook(url.pathname, method, res);
    const headers = new Headers(res.headers);
    headers.set('date', new Date(Date.now() + (opts.skewMs ?? 0)).toUTCString());
    return new Response(res.status === 204 ? null : await res.text(), { status: res.status, headers });
  }) as typeof fetch;
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function rig() {
  const a = newTestApp();
  a.store.upsertUser({ id: 'local:agent', username: 'agent' });
  const raw = newToken();
  createAPIToken(a.store, 'local:agent', 'agent-runtime', raw, { expiresAt: null, scopes: ['read', 'write'] });
  const dir = mkdtempSync(join(tmpdir(), 'runner-'));
  dirs.push(dir);
  const vault = join(dir, 'vault.json');
  const script = (name: string, body: string) => {
    const p = join(dir, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o700);
    return p;
  };
  const custody = script('custody', `cat > "${vault}"`);
  const refuse = script('refuse', 'cat >/dev/null; exit 10');
  const unsure = script('unsure', 'cat >/dev/null; exit 3');
  const savedButFailed = script('saved-but-failed', `cat > "${vault}"; exit 3`);
  const savedThenHung = script('saved-then-hung', `cat > "${vault}"; sleep 5`);
  const noEnvToken = script('no-env-token', 'cat >/dev/null; [ -z "$PASTE_API_TOKEN" ]');
  const adopted = script('adopted', 'cat >/dev/null; exit 0');
  const pending = script('pending', 'cat >/dev/null; exit 1');
  const statePath = join(dir, 'state.json');
  const held = () => JSON.parse(readFileSync(vault, 'utf8')) as { generation: number; PASTE_API_TOKEN: string };
  return { ...a, raw, dir, statePath, custody, refuse, unsure, savedButFailed, savedThenHung, noEnvToken, adopted, pending, held };
}
const works = (token: string) => callPipeline('GET', '/api/me', { headers: { authorization: `Bearer ${token}` } })
  .then(async (r) => (await r.json()).authenticated as boolean);
const later = pipelineFetch({ skewMs: MIN_OVERLAP_MS + 5_000 });
const listed = (store: ReturnType<typeof newTestApp>['store']) => store.listTokens('local:agent').length;

describe('paste-token-runner', () => {
  it('runs a whole generation: not due, mint into custody, wait for adoption and overlap, retire', async () => {
    const r = rig();
    const opts = { base, statePath: r.statePath, custody: r.custody, receipt: r.pending };
    expect(await runOnce({ ...opts, fetchFn: pipelineFetch(), token: r.raw })).toEqual({ generation: 0, status: 'not_due' });
    expect(existsSync(r.statePath)).toBe(false);

    expect(await runOnce({ ...opts, fetchFn: pipelineFetch(), token: r.raw, minAgeDays: 0 })).toEqual({ generation: 1, status: 'custodied' });
    const { generation, PASTE_API_TOKEN: next } = r.held();
    expect(generation).toBe(1);
    expect(await works(next)).toBe(true);
    expect(await works(r.raw)).toBe(true);
    const state = await readState(r.statePath);
    expect(state).toMatchObject({ phase: 'custodied', generation: 1, current_hash: hashToken(r.raw), candidate_hash: hashToken(next) });
    expect(JSON.stringify(state)).not.toContain(next);
    const names = r.store.listTokens('local:agent').map((t) => t.name);
    expect(names).toHaveLength(2);
    expect(names).toEqual(expect.arrayContaining(['agent-runtime', expect.stringMatching(/^agent-runtime g1\.[0-9a-f]{8}$/)]));

    // Still run with the previous token: wait, never revoke.
    expect(await runOnce({ ...opts, fetchFn: later, token: r.raw })).toEqual({ generation: 1, status: 'awaiting_candidate' });
    expect(await runOnce({ ...opts, fetchFn: later, token: next })).toEqual({ generation: 1, status: 'awaiting_adoption' });
    expect(await runOnce({ ...opts, fetchFn: pipelineFetch(), token: next, receipt: r.adopted })).toEqual({ generation: 1, status: 'awaiting_overlap' });
    expect(await works(r.raw)).toBe(true);

    expect(await runOnce({ ...opts, fetchFn: later, token: next, receipt: r.adopted })).toEqual({ generation: 1, status: 'retired' });
    expect(await works(r.raw)).toBe(false);
    expect(await works(next)).toBe(true);
    expect(await readState(r.statePath)).toMatchObject({ phase: 'idle', generation: 1, current_hash: hashToken(next) });
    // The age counts from the retirement now.
    expect(await runOnce({ ...opts, fetchFn: later, token: next })).toEqual({ generation: 1, status: 'not_due' });
  });

  it('rolls back when custody refused: the next run still gets the current token', async () => {
    const r = rig();
    const opts = { base, statePath: r.statePath, receipt: r.pending, fetchFn: pipelineFetch(), token: r.raw, force: true };
    // A verified compare-and-swap rejection is reported apart from an unknown answer.
    await expect(runOnce({ ...opts, custody: r.refuse })).rejects.toMatchObject({ code: 'custody_rejected', generation: 1 });
    expect(await readState(r.statePath)).toMatchObject({ phase: 'custodying', generation: 1 });
    expect(listed(r.store)).toBe(2);
    // A custody write may still be under way: wait before deciding it never happened.
    expect(await runOnce({ ...opts, custody: r.custody })).toEqual({ generation: 1, status: 'awaiting_custody' });
    const graceLater = pipelineFetch({ skewMs: RECONCILE_GRACE_MS + 5_000 });
    expect(await runOnce({ ...opts, fetchFn: graceLater, custody: r.custody })).toEqual({ generation: 1, status: 'custody_rolled_back' });
    expect(listed(r.store)).toBe(1);
    expect(await readState(r.statePath)).toMatchObject({ phase: 'idle', generation: 0, due: true });
    // Still due without --force, though the token is younger than --min-age-days.
    expect(await runOnce({ ...opts, force: false, custody: r.custody })).toEqual({ generation: 1, status: 'custodied' });
    expect(r.held().generation).toBe(1);
  });

  it('keeps the candidate when custody stored it but reported a failure', async () => {
    const r = rig();
    const opts = { base, statePath: r.statePath, receipt: r.pending, fetchFn: pipelineFetch(), force: true };
    await expect(runOnce({ ...opts, token: r.raw, custody: r.savedButFailed })).rejects.toMatchObject({ code: 'custody_unknown', generation: 1 });
    const next = r.held().PASTE_API_TOKEN;
    expect(await runOnce({ ...opts, token: next, custody: r.custody })).toEqual({ generation: 1, status: 'awaiting_adoption' });
    expect(await readState(r.statePath)).toMatchObject({ phase: 'custodied', candidate_hash: hashToken(next) });
    expect(await works(next)).toBe(true);
    expect(await works(r.raw)).toBe(true);
  });

  it('keeps the candidate when custody stored it and its reply was lost to the timeout', async () => {
    const r = rig();
    const opts = { base, statePath: r.statePath, receipt: r.pending, fetchFn: pipelineFetch(), force: true, hookTimeoutMs: 1_000 };
    await expect(runOnce({ ...opts, token: r.raw, custody: r.savedThenHung })).rejects.toMatchObject({ code: 'custody_unknown', generation: 1 });
    // Nothing is revoked or minted again before the next run shows what custody holds.
    expect(listed(r.store)).toBe(2);
    expect(await readState(r.statePath)).toMatchObject({ phase: 'custodying', generation: 1 });
    const next = r.held().PASTE_API_TOKEN;
    const graceLater = pipelineFetch({ skewMs: RECONCILE_GRACE_MS + 5_000 });
    expect(await runOnce({ ...opts, fetchFn: graceLater, token: next, custody: r.custody })).toEqual({ generation: 1, status: 'awaiting_adoption' });
    expect(listed(r.store)).toBe(2);
    expect(await works(next)).toBe(true);
    expect(await works(r.raw)).toBe(true);
  });

  it('an unknown custody answer followed by the old token waits, then rolls back the exact candidate', async () => {
    const r = rig();
    const opts = { base, statePath: r.statePath, receipt: r.pending, fetchFn: pipelineFetch(), token: r.raw, force: true };
    await expect(runOnce({ ...opts, custody: r.unsure })).rejects.toMatchObject({ code: 'custody_unknown', generation: 1 });
    const other = newToken();
    createAPIToken(r.store, 'local:agent', 'agent-runtime', other, { expiresAt: null, scopes: ['read', 'write'] });
    expect(await runOnce({ ...opts, custody: r.custody })).toEqual({ generation: 1, status: 'awaiting_custody' });
    const graceLater = pipelineFetch({ skewMs: RECONCILE_GRACE_MS + 5_000 });
    expect(await runOnce({ ...opts, fetchFn: graceLater, custody: r.custody })).toEqual({ generation: 1, status: 'custody_rolled_back' });
    expect(listed(r.store)).toBe(2); // current and the unrelated same-name token
    expect(await works(other)).toBe(true);
  });

  it('reconciles a mint whose answer was lost after a grace period, sparing other tokens', async () => {
    const r = rig();
    const lost = pipelineFetch({ hook: (path, method, res) => {
      if (path === '/api/tokens' && method === 'POST' && res.status === 201) throw new TypeError('socket hang up');
      return res;
    } });
    const opts = { base, statePath: r.statePath, custody: r.custody, receipt: r.pending, token: r.raw, force: true };
    await expect(runOnce({ ...opts, fetchFn: lost })).rejects.toMatchObject({ code: 'mint_unknown', generation: 1 });
    expect(listed(r.store)).toBe(2);
    expect(await readState(r.statePath)).toMatchObject({ phase: 'minting', generation: 1 });
    createAPIToken(r.store, 'local:agent', 'laptop', newToken(), { expiresAt: null, scopes: ['read'] });
    createAPIToken(r.store, 'local:agent', 'agent-runtime', newToken(), { expiresAt: null, scopes: ['read', 'write'] });

    expect(await runOnce({ ...opts, fetchFn: pipelineFetch(), force: false })).toEqual({ generation: 1, status: 'awaiting_reconcile' });
    expect(listed(r.store)).toBe(4);
    const graceLater = pipelineFetch({ skewMs: RECONCILE_GRACE_MS + 5_000 });
    expect(await runOnce({ ...opts, fetchFn: graceLater, force: false })).toEqual({ generation: 1, status: 'custodied' });
    expect(listed(r.store)).toBe(4); // current, laptop, an unrelated same-name token, the new one
    expect(r.held().generation).toBe(1);
    expect(await works(r.held().PASTE_API_TOKEN)).toBe(true);
  });

  it('revokes only late tokens from mints it recorded, sparing look-alikes from another installation', async () => {
    const r = rig();
    // The first mint's answer is lost; its run recorded the attempt before asking.
    const lost = pipelineFetch({ hook: (path, method, res) => {
      if (path === '/api/tokens' && method === 'POST' && res.status === 201) throw new TypeError('socket hang up');
      return res;
    } });
    const opts = { base, statePath: r.statePath, custody: r.custody, receipt: r.adopted, force: true };
    await expect(runOnce({ ...opts, fetchFn: lost, token: r.raw })).rejects.toMatchObject({ code: 'mint_unknown', generation: 1 });
    const first = ((await readState(r.statePath)) as { attempt: string }).attempt;
    const graceLater = pipelineFetch({ skewMs: RECONCILE_GRACE_MS + 5_000 });
    expect(await runOnce({ ...opts, fetchFn: graceLater, token: r.raw })).toEqual({ generation: 1, status: 'custodied' });
    expect(await readState(r.statePath)).toMatchObject({ phase: 'custodied', attempts: [first, expect.any(String)] });
    const next = r.held().PASTE_API_TOKEN;

    // That lost request outlived the reconcile and made a token after all.
    const late = newToken();
    createAPIToken(r.store, 'local:agent', `agent-runtime g1.${first}`, late, { expiresAt: null, scopes: ['read', 'write'] });
    // Another installation on the same account: same base name and label pattern, same and other generation.
    const foreign = [newToken(), newToken()];
    createAPIToken(r.store, 'local:agent', 'agent-runtime g1.0badf00d', foreign[0], { expiresAt: null, scopes: ['read', 'write'] });
    createAPIToken(r.store, 'local:agent', 'agent-runtime g7.0badf00d', foreign[1], { expiresAt: null, scopes: ['read', 'write'] });

    expect(await runOnce({ ...opts, fetchFn: later, token: next })).toEqual({ generation: 1, status: 'retired' });
    expect(await works(late)).toBe(false);
    expect(await works(r.raw)).toBe(false);
    expect(await works(next)).toBe(true);
    for (const t of foreign) expect(await works(t)).toBe(true);
    // Retirement clears the record: the next generation starts with no attempts.
    expect(await readState(r.statePath)).not.toHaveProperty('attempts');
  });

  it('refuses a state file with a malformed attempt record', async () => {
    const r = rig();
    for (const attempts of [['nothex!!'], 'abc', Array.from({ length: 33 }, () => '0badf00d')]) {
      writeFileSync(r.statePath, JSON.stringify({ phase: 'idle', generation: 1, current_hash: hashToken(r.raw), attempts }));
      await expect(readState(r.statePath)).rejects.toMatchObject({ code: 'state_corrupt' });
    }
  });

  it('never runs two at once on one state file', async () => {
    const r = rig();
    const release = await lockfile.lock(r.statePath, { realpath: false, retries: 0 });
    try {
      await expect(runOnce({ base, statePath: r.statePath, custody: r.custody, receipt: r.pending, fetchFn: pipelineFetch(), token: r.raw, force: true }))
        .rejects.toMatchObject({ code: 'locked' });
    } finally {
      await release();
    }
    expect(listed(r.store)).toBe(1);
  });

  it('refuses a token that is not the recorded one and a corrupt state file, keeping its bytes', async () => {
    const r = rig();
    const opts = { base, statePath: r.statePath, custody: r.custody, receipt: r.pending, fetchFn: pipelineFetch(), force: true };
    await writeState(r.statePath, { phase: 'idle', generation: 4, current_hash: hashToken(r.raw) });
    await expect(runOnce({ ...opts, token: newToken() })).rejects.toMatchObject({ code: 'token_not_current' });
    await expect(runOnce({ ...opts, token: 'nope' })).rejects.toMatchObject({ code: 'token_malformed' });

    writeFileSync(r.statePath, '{"phase":"minting",');
    await expect(runOnce({ ...opts, token: r.raw })).rejects.toMatchObject({ code: 'state_corrupt' });
    const copy = readdirSync(r.dir).find((f) => f.startsWith('state.json.corrupt-'));
    expect(copy && readFileSync(join(r.dir, copy), 'utf8')).toBe('{"phase":"minting",');
    expect(listed(r.store)).toBe(1);
  });

  it('treats a hook that hangs, is missing or exits non-zero as a no', async () => {
    const r = rig();
    const slow = join(r.dir, 'slow');
    writeFileSync(slow, '#!/bin/sh\nsleep 5\n');
    chmodSync(slow, 0o700);
    expect(await runHook(slow, {}, 200)).toBe(false);
    expect(await runHook(join(r.dir, 'absent'), {}, 200)).toBe(false);
    expect(await runHook(r.refuse, {}, 2000)).toBe(false);
    expect(await runHook(r.adopted, {}, 2000)).toBe(true);
    expect(await hookOutcome(r.refuse, {}, 2000)).toBe('rejected');
    expect(await hookOutcome(r.unsure, {}, 2000)).toBe('unknown');
    expect(await hookOutcome(slow, {}, 200)).toBe('unknown');
    process.env.PASTE_API_TOKEN = 'must-not-reach-hooks';
    try {
      expect(await runHook(r.noEnvToken, {}, 2000)).toBe(true);
    } finally {
      delete process.env.PASTE_API_TOKEN;
    }
  });

  it('prints one value-free line from the command line', async () => {
    const { execFileSync } = await import('node:child_process');
    const r = rig();
    let out = '';
    try {
      execFileSync(process.execPath, ['scripts/paste-token-runner.mjs', '--state', r.statePath], {
        env: { PATH: process.env.PATH, PASTE_URL: base, PASTE_API_TOKEN: r.raw }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      out = (e as { stdout: string }).stdout;
    }
    expect(JSON.parse(out)).toEqual({ status: 'failed', error: 'usage' });
    expect(out).not.toContain(r.raw);
    expect(RunnerError).toBeDefined();
  });
});
