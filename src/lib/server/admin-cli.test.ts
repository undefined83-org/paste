// Port of cmd/admin/main_test.go (TestResolveUser, every assertion kept),
// plus end-to-end checks of the CLI's output and exit codes, which the Go
// binary had no tests for but operators script against.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveUser, runAdmin, type IO } from './admin-cli';
import { hashToken } from './auth/token';
import { NotFoundError, Store, USER_SOURCE_GITLAB } from './storage';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-admin-'));
  dirs.push(d);
  return d;
}

// The two lifecycle tests run 15 or more admin commands, each opening and
// migrating the store; on a shared CI runner that can exceed vitest's 5 s
// default. The bound only caps a hang, nothing waits on it.
const MULTI_STEP_TIMEOUT_MS = 30_000;

async function cli(argv: string[], env: Record<string, string | undefined> = {}) {
  let stdout = '';
  let stderr = '';
  const io: IO = {
    stdout: { write: (s) => void (stdout += s) },
    stderr: { write: (s) => void (stderr += s) },
    env,
  };
  const code = await runAdmin(argv, io);
  return { code, stdout, stderr };
}

describe('resolveUser (Go TestResolveUser)', () => {
  it('resolves ids, usernames, and refuses ambiguity', async () => {
    const st = Store.open(tempDir());
    try {
      // OAuth user with a bare numeric id.
      st.upsertUser({ id: '42', username: 'oauthy', source: USER_SOURCE_GITLAB });
      // Local user, addressed by username.
      st.createLocalUser({ id: 'local:bot', username: 'bot' });

      // Resolve by exact id, by username, and by local id form.
      for (const [input, want] of [
        ['42', '42'],
        ['oauthy', '42'],
        ['bot', 'local:bot'],
        ['local:bot', 'local:bot'],
        ['BOT', 'local:bot'], // case-insensitive username
      ]) {
        expect(resolveUser(st, input), `resolveUser(${input})`).toBe(want);
      }

      // Unknown value is a clean not-found.
      expect(() => resolveUser(st, 'nobody')).toThrow(NotFoundError);

      // Numeric-username collision: a local user whose username "77" differs
      // from an OAuth user whose id is "77" — bare "77" is ambiguous.
      st.upsertUser({ id: '77', username: 'sevenseven', source: USER_SOURCE_GITLAB });
      st.createLocalUser({ id: 'local:77', username: '77' });
      expect(() => resolveUser(st, '77')).toThrow(/ambiguous/);
      // The explicit id form stays unambiguous.
      expect(resolveUser(st, 'local:77')).toBe('local:77');
    } finally {
      st.close();
    }
  });
});

describe('paste-admin CLI', () => {
  it('prints usage and exits 2 without a subcommand or with an unknown one', async () => {
    const none = await cli([]);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain('Usage: paste-admin <subcommand> [flags]');
    expect(none.stderr.endsWith("Run 'paste-admin <subcommand> -h' for flags.\n")).toBe(true);
    const unknown = await cli(['frobnicate']);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr.startsWith('paste-admin: unknown subcommand "frobnicate"\n\n')).toBe(true);
    expect((await cli(['help'])).code).toBe(2);
  });

  it('requires a data dir', async () => {
    const r = await cli(['list-users']);
    expect(r.code).toBe(2);
    expect(r.stderr).toBe('--data-dir required (or set DATA_DIR)\n');
  });

  it('prints Go-style flag usage on -h (exit 0) and on a bad flag (exit 2)', async () => {
    const h = await cli(['mint-token', '-h'], { DATA_DIR: '/data' });
    expect(h.code).toBe(0);
    expect(h.stderr).toBe(
      'Usage of mint-token:\n' +
        '  -data-dir string\n    \tdata directory (default "/data")\n' +
        '  -expires-at string\n    \tRFC3339 timestamp or never (default TOKEN_EXPIRY_DAYS, 90 days)\n' +
        '  -name string\n    \thuman-readable token label\n' +
        '  -scopes string\n    \tcomma-separated read,write scopes, or provision alone (default \"read,write\")\n' +
        '  -user string\n    \tuser id (e.g. local:local-admin) or username\n',
    );
    const bad = await cli(['list-users', '--bogus']);
    expect(bad.code).toBe(2);
    expect(bad.stderr.startsWith('flag provided but not defined: -bogus\nUsage of list-users:\n')).toBe(true);
    const missing = await cli(['list-users', '--data-dir']);
    expect(missing.code).toBe(2);
    expect(missing.stderr.startsWith('flag needs an argument: -data-dir\n')).toBe(true);
  });

  it('mint-token gives the provision scope alone, to a non-admin account', async () => {
    const dir = tempDir();
    await cli(['bootstrap-admin', '--data-dir', dir]);
    // Only the CLI issues the provisioning scope, and only on its own.
    // It goes to an account that can do nothing else, so never to an admin.
    const toAdmin = await cli(['mint-token', '--data-dir', dir, '--user', 'local-admin', '--name', 'prov', '--scopes', 'provision', '--expires-at', 'never']);
    expect(toAdmin).toMatchObject({
      code: 1, stdout: '', stderr: 'store token: the provision scope is not given to an admin account; create a separate non-admin account for it\n',
    });
    const seed = Store.open(dir);
    try {
      seed.createLocalUser({ id: 'local:provisioner', username: 'provisioner', isAdmin: false });
      seed.createToken('seed-provision-hash', 'local:provisioner', 'seed', { expiresAt: null, scopes: ['provision'] });
      expect(seed.provisionAccount('local:provisioner', 'made-bot', '', 'made-bot-hash', 'provisioned', { expiresAt: null, scopes: ['read', 'write'] }).outcome).toBe('created');
    } finally {
      seed.close();
    }
    const prov = await cli(['mint-token', '--data-dir', dir, '--user', 'provisioner', '--name', 'prov', '--scopes', 'provision', '--expires-at', 'never']);
    expect(prov.code).toBe(0);
    // An account a provisioning token made is never promoted.
    const promote = await cli(['grant-admin', '--data-dir', dir, '--user', 'made-bot']);
    expect(promote).toMatchObject({ code: 1, stdout: '', stderr: 'set admin: an account created by a provisioning token cannot be an admin\n' });
    const mixed = await cli(['mint-token', '--data-dir', dir, '--user', 'provisioner', '--scopes', 'read,provision']);
    expect(mixed).toMatchObject({ code: 1, stdout: '', stderr: 'store token: scopes must contain only read and write\n' });
    const provStore = Store.open(dir);
    try {
      expect(provStore.lookupToken(hashToken(prov.stdout.trimEnd()))).toMatchObject({ name: 'prov', scopes: ['provision'], expiresAt: null });
    } finally {
      provStore.close();
    }
  });

  it('list-tokens shows a user\'s tokens without the token, and revoke-token deletes exactly the one chosen', async () => {
    const dir = tempDir();
    await cli(['bootstrap-admin', '--data-dir', dir]);
    const keep = (await cli(['mint-token', '--data-dir', dir, '--user', 'local-admin', '--name', 'keep', '--expires-at', 'never'])).stdout.trimEnd();
    const drop = (await cli(['mint-token', '--data-dir', dir, '--user', 'local-admin', '--name', 'drop', '--scopes', 'read', '--expires-at', '2030-01-02T03:04:05Z'])).stdout.trimEnd();
    const seed = Store.open(dir);
    try {
      seed.createLocalUser({ id: 'local:other', username: 'other', isAdmin: false });
      seed.createToken('abcdef0123456789aaaa', 'local:other', 'twin-a', { expiresAt: null, scopes: ['read'] });
      seed.createToken('abcdef0123456789bbbb', 'local:other', 'twin-b', { expiresAt: null, scopes: ['read'] });
    } finally {
      seed.close();
    }

    const list = await cli(['list-tokens', '--data-dir', dir, '--user', 'local-admin']);
    expect(list.code).toBe(0);
    expect(list.stdout).not.toContain(keep);
    expect(list.stdout).not.toContain(drop);
    const lines = list.stdout.trimEnd().split('\n').map((l) => l.split(/ {2,}/));
    expect(lines[0]).toEqual(['HASH', 'NAME', 'SCOPES', 'EXPIRES', 'CREATED', 'LAST USED']);
    expect(lines.slice(1).map((l) => [l[0], l[1], l[2], l[3], l[5]]).sort((a, b) => a[1]!.localeCompare(b[1]!, 'en'))).toEqual([
      [hashToken(drop).slice(0, 12), '"drop"', 'read', '2030-01-02T03:04:05Z', 'never'],
      [hashToken(keep).slice(0, 12), '"keep"', 'read,write', 'never', 'never'],
    ]);

    // The hash must be given, must be hex, and must pick one token of that user.
    expect(await cli(['revoke-token', '--data-dir', dir, '--user', 'local-admin'])).toMatchObject({ code: 2, stdout: '' });
    expect(await cli(['revoke-token', '--data-dir', dir, '--user', 'local-admin', '--hash', hashToken(drop).slice(0, 7)])).toMatchObject({ code: 2, stdout: '' });
    expect(await cli(['revoke-token', '--data-dir', dir, '--user', 'local-admin', '--hash', '%%%%%%%%'])).toMatchObject({ code: 2, stdout: '' });
    expect(await cli(['revoke-token', '--data-dir', dir, '--user', 'other', '--hash', hashToken(drop).slice(0, 12)])).toEqual({
      code: 1, stdout: '', stderr: `revoke token: no token of local:other has a hash starting with ${hashToken(drop).slice(0, 12)}\n`,
    });
    expect(await cli(['revoke-token', '--data-dir', dir, '--user', 'other', '--hash', 'abcdef0123456789'])).toEqual({
      code: 1, stdout: '', stderr: 'revoke token: 2 tokens of local:other have a hash starting with abcdef0123456789; give more characters (list-tokens --full-hash)\n',
    });
    const names = () => {
      const st = Store.open(dir);
      try {
        return [...st.listTokens('local:local-admin'), ...st.listTokens('local:other')].map((t) => t.name).sort();
      } finally {
        st.close();
      }
    };
    expect(names()).toEqual(['drop', 'keep', 'twin-a', 'twin-b']);

    // Two tokens that share all 12 printed characters are told apart by the whole hash.
    const whole = await cli(['list-tokens', '--data-dir', dir, '--user', 'other', '--full-hash']);
    expect(whole.stdout.trimEnd().split('\n').slice(1).map((l) => l.split(/ {2,}/).slice(0, 2)).sort()).toEqual([
      ['abcdef0123456789aaaa', '"twin-a"'], ['abcdef0123456789bbbb', '"twin-b"'],
    ]);

    const revoked = await cli(['revoke-token', '--data-dir', dir, '--user', 'local-admin', '--hash', hashToken(drop).slice(0, 12).toUpperCase()]);
    expect(revoked).toEqual({ code: 0, stdout: `revoked token user=local:local-admin name="drop" hash=${hashToken(drop).slice(0, 12)}\n`, stderr: '' });
    const twin = await cli(['revoke-token', '--data-dir', dir, '--user', 'other', '--hash', 'abcdef0123456789b']);
    expect(twin.stdout).toBe('revoked token user=local:other name="twin-b" hash=abcdef012345\n');
    const after = Store.open(dir);
    try {
      expect(() => after.lookupToken(hashToken(drop))).toThrow(NotFoundError);
      expect(after.lookupToken(hashToken(keep))).toMatchObject({ name: 'keep' });
      expect(after.listTokens('local:other').map((t) => t.name)).toEqual(['twin-a']);
    } finally {
      after.close();
    }
  }, MULTI_STEP_TIMEOUT_MS);

  it('a token name cannot draw a row or drive the terminal in list-tokens and revoke-token output', async () => {
    const dir = tempDir();
    await cli(['bootstrap-admin', '--data-dir', dir]);
    // Account holders name their own tokens: a line break, an escape sequence, a line
    // separator and a right-to-left override, shaped like another token's row.
    const name = 'x"\nabcdef012345  "real"  read,write\u001b[2K\u2028\u202e';
    const seed = Store.open(dir);
    try {
      seed.createToken('feedface00000000', 'local:local-admin', name, { expiresAt: null, scopes: ['read'] });
    } finally {
      seed.close();
    }
    const quoted = '"x\\"\\nabcdef012345  \\"real\\"  read,write\\u001b[2K\\u{2028}\\u{202e}"';
    const list = await cli(['list-tokens', '--data-dir', dir, '--user', 'local-admin']);
    expect(list.stdout.trimEnd().split('\n')).toHaveLength(2);
    expect(list.stdout).toContain(`feedface0000  ${quoted}  read  `);
    expect(/[\u001b\u2028\u202e]/.test(list.stdout)).toBe(false);
    const revoked = await cli(['revoke-token', '--data-dir', dir, '--user', 'local-admin', '--hash', 'feedface']);
    expect(revoked).toEqual({ code: 0, stdout: `revoked token user=local:local-admin name=${quoted} hash=feedface0000\n`, stderr: '' });
  });

  it('bootstrap-admin, mint-token, list-users, deactivate/reactivate, grant/revoke-admin', async () => {
    const dir = tempDir();
    const boot = await cli(['bootstrap-admin', '--data-dir', dir]);
    expect(boot).toEqual({ code: 0, stdout: 'admin user ready: id=local:local-admin username=local-admin is_admin=true\n', stderr: '' });

    // DATA_DIR from the environment, -flag=value form, bare username.
    const mint = await cli(['mint-token', '-user=local-admin', '-name', ' initial '], { DATA_DIR: dir });
    expect(mint.code).toBe(0);
    expect(mint.stderr).toBe('minted token user=local:local-admin name=initial\n');
    const raw = mint.stdout.trimEnd();
    expect(mint.stdout).toBe(raw + '\n');
    expect(raw).toMatch(/^[A-Za-z0-9]{40}$/);

    const defaultName = await cli(['mint-token', '--data-dir', dir, '--user', 'local:local-admin']);
    expect(defaultName.stderr).toBe('minted token user=local:local-admin name=cli-minted\n');

    const st = Store.open(dir);
    try {
      const tok = st.lookupToken(hashToken(raw));
      expect(tok.userId).toBe('local:local-admin');
      expect(tok.name).toBe('initial');
      st.createLocalUser({ id: 'local:bot', username: 'bot' });
    } finally {
      st.close();
    }

    const pad = (s: string, n: number) => s.padEnd(n);
    const row = (a: string, b: string, c: string, d: string, e: string) => `${pad(a, 32)}  ${pad(b, 20)}  ${pad(c, 6)}  ${pad(d, 8)}  ${pad(e, 8)}\n`;
    const list = await cli(['list-users', '--data-dir', dir]);
    expect(list.code).toBe(0);
    expect(list.stdout).toBe(
      row('ID', 'USERNAME', 'ADMIN', 'SOURCE', 'STATE') +
        row('local:local-admin', 'local-admin', 'true', 'local', 'active') +
        row('local:bot', 'bot', 'false', 'local', 'active'),
    );

    const off = await cli(['deactivate-user', '--data-dir', dir, '--user', 'bot']);
    expect(off).toEqual({ code: 0, stdout: 'user local:bot deactivated (access stopped; pastes preserved)\n', stderr: '' });
    expect((await cli(['list-users', '--data-dir', dir])).stdout).toContain(row('local:bot', 'bot', 'false', 'local', 'inactive'));
    const on = await cli(['reactivate-user', '--data-dir', dir, '--user', 'local:bot']);
    expect(on).toEqual({ code: 0, stdout: 'user local:bot reactivated (access restored)\n', stderr: '' });

    const grant = await cli(['grant-admin', '--data-dir', dir, '--user', 'bot']);
    expect(grant).toEqual({ code: 0, stdout: 'user local:bot is_admin=true\n', stderr: '' });
    expect((await cli(['list-users', '--data-dir', dir])).stdout).toContain(row('local:bot', 'bot', 'true', 'local', 'active'));
    const revoke = await cli(['revoke-admin', '--data-dir', dir, '--user', 'local:bot']);
    expect(revoke).toEqual({ code: 0, stdout: 'user local:bot is_admin=false\n', stderr: '' });
    expect((await cli(['list-users', '--data-dir', dir])).stdout).toContain(row('local:bot', 'bot', 'false', 'local', 'active'));
    expect(await cli(['grant-admin', '--data-dir', dir, '--user', 'nobody'])).toEqual({ code: 1, stdout: '', stderr: 'lookup user: storage: not found\n' });
    expect(await cli(['revoke-admin', '--data-dir', dir])).toEqual({ code: 2, stdout: '', stderr: '--user required\n' });

    const nobody = await cli(['mint-token', '--data-dir', dir, '--user', 'nobody']);
    expect(nobody).toEqual({ code: 1, stdout: '', stderr: 'lookup user: storage: not found\n' });
    const noUser = await cli(['deactivate-user', '--data-dir', dir]);
    expect(noUser).toEqual({ code: 2, stdout: '', stderr: '--user required\n' });
  }, MULTI_STEP_TIMEOUT_MS);
});


describe('token policy CLI', () => {
  it('mints configurable, explicit and permanent policy and reverts without losing hashes', async () => {
    const dir = tempDir();
    expect((await cli(['bootstrap-admin', '--data-dir', dir])).code).toBe(0);
    const start = Date.now();
    const configured = await cli(['mint-token', '--user', 'local:local-admin'], { DATA_DIR: dir, TOKEN_EXPIRY_DAYS: '3' });
    const explicit = await cli(['mint-token', '--user', 'local:local-admin', '--expires-at', '2030-01-01T00:00:00Z', '--scopes', 'read'], { DATA_DIR: dir });
    const permanent = await cli(['mint-token', '--user', 'local:local-admin', '--expires-at', 'never', '--scopes', 'read,write'], { DATA_DIR: dir });
    for (const result of [configured, explicit, permanent]) {
      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toMatch(/^[A-Za-z0-9_-]{40}$/);
      expect(result.stderr).not.toContain(result.stdout.trim());
    }
    const store = Store.open(dir);
    try {
      const first = store.lookupToken(hashToken(configured.stdout.trim()));
      expect(first.expiresAt!.getTime()).toBeGreaterThanOrEqual(start + 3 * 86400000 - 1000);
      expect(first.expiresAt!.getTime()).toBeLessThanOrEqual(Date.now() + 3 * 86400000);
      expect(store.lookupToken(hashToken(explicit.stdout.trim()))).toMatchObject({ expiresAt: new Date('2030-01-01T00:00:00Z'), scopes: ['read'], token: '' });
      expect(store.lookupToken(hashToken(permanent.stdout.trim()))).toMatchObject({ expiresAt: null, scopes: ['read', 'write'], token: '' });
    } finally { store.close(); }
    for (const args of [['--scopes', 'admin'], ['--expires-at', '2020-01-01T00:00:00Z']]) {
      const bad = await cli(['mint-token', '--user', 'local:local-admin', ...args], { DATA_DIR: dir });
      expect(bad.code).toBe(1);
      expect(bad.stdout).toBe('');
    }
    const rc = await cli(['revert-conversions', '--data-dir', dir]);
    expect(rc.code).toBe(0);
    expect(rc.stdout).toContain('conversions_parked');
    {
      const cdb = new Database(path.join(dir, 'paste.sqlite'));
      try {
        expect((cdb.prepare('PRAGMA table_info(conversions)').all() as { name: string }[]).map(c => c.name)).not.toContain('target');
        expect(cdb.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'conversions_parked'").get()).toEqual({ n: 1 });
      } finally { cdb.close(); }
    }
    expect((await cli(['revert-token-policy', '--data-dir', dir])).code).toBe(0);
    const db = new Database(path.join(dir, 'paste.sqlite'));
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM api_tokens').get()).toEqual({ n: 3 });
      const columns = db.prepare('PRAGMA table_info(api_tokens)').all() as { name: string }[];
      expect(columns.map(c => c.name)).not.toContain('expires_at');
      expect(columns.map(c => c.name)).not.toContain('scopes');
      expect(db.prepare('SELECT hash FROM api_tokens').all()).toHaveLength(3);
    } finally { db.close(); }
  }, MULTI_STEP_TIMEOUT_MS);
});
