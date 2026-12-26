// Port of cmd/admin/main.go — the operator CLI. It opens the same storage
// layer the server uses and provides imperative actions that bypass HTTP
// auth (run on the host / in the pod with filesystem access to the SQLite DB).
//
// Subcommands:
//
//   bootstrap-admin   Ensure the default local admin user exists.
//   mint-token        Mint an API token for a user; prints the raw value.
//   list-tokens       List a user's tokens: hash prefix, name, scopes, expiry, use.
//   revoke-token      Delete one token of a user, chosen by its hash prefix.
//   list-users        List all users with id, username, is_admin, source, state.
//   deactivate-user   Move a user to inactive: access stops, pastes preserved.
//   reactivate-user   Restore a previously deactivated user's access.
//   grant-admin       Give a user the admin role (admin REST API and UI).
//   revoke-admin      Take the admin role away from a user.
//   relink-user       Move an old user row's pastes and tokens to the user
//                     the same person now signs in as (paste#17).
//   adopt-user        Mark a pre-#17 user row as a verified GitLab identity,
//                     so sign-ins match it (paste#18).
//   migrate-objects   Move upload bytes from the data directory to the
//                     object store, verifying each row first (paste#21).
//
// Both act on identities: run them only after the person's old and current
// GitLab accounts are verified (IAM), never on a username match alone.
//
// Typical first-time setup:
//
//   paste-admin bootstrap-admin --data-dir ./data --username local-admin
//   paste-admin mint-token      --data-dir ./data --user local:local-admin --name initial
//
// The printed token is the only chance to see it — only its sha256 hash is
// stored. Entry point: scripts/admin.ts (bundled to build/scripts/admin.js).
import Database from 'better-sqlite3';
import path from 'node:path';
import { DB_FILENAME } from './storage/store';
import { conversionsDown } from './storage/conversion-migration';
import { parseTokenPolicy, tokenExpiryDays } from './auth/token-policy';
import { createAPIToken } from './auth/token';
import { runListTokens, runRevertTokenPolicy, runRevokeToken } from './admin-cli-tokens';
import { loadConfig, validateObjectStore } from './config';
import { Exit, FlagSet, goQuote, padRight, type Output } from './goflag';
import { newToken } from './id';
import { objectStoreFor } from './objectstore';
import { NotFoundError, Store, isActive, migrateObjects, type ObjectStore, type User } from './storage';

export interface IO {
  stdout: Output;
  stderr: Output;
  env: Record<string, string | undefined>;
  /** Replaces the object store the env would configure (tests). */
  objects?: ObjectStore | null;
}

const USAGE = `Usage: paste-admin <subcommand> [flags]

Subcommands:
  bootstrap-admin   Ensure the default local admin user exists.
  mint-token        Mint an API token for a user; prints raw token to stdout.
  list-tokens       List a user's tokens (hash prefix, name, scopes, expiry, last use); never the token.
  revoke-token      Delete one token of a user, chosen by its hash prefix from list-tokens.
  revert-token-policy  Remove token expiry/scope columns with the app stopped, before downgrading.
  revert-conversions   Restore the paste#9 conversions table with the app stopped, before downgrading.
  list-users        List users (with active/inactive state).
  deactivate-user   Move a user to inactive: access stops, pastes preserved.
  reactivate-user   Restore a previously deactivated user's access.
  grant-admin       Give a user the admin role.
  revoke-admin      Take the admin role away from a user.
  relink-user       Move an old user's pastes and tokens to the user they sign in as now.
  adopt-user        Mark a pre-#17 user row as a verified GitLab identity (issuer + id).
  migrate-objects   Move upload bytes to the object store, verified row by row (dry run by default).
  continuous-protection  Read-only readiness: all referenced bytes on s3 and new writes targeting s3.
  apply-default-expiry  Give every permanent paste an expiry (paste#11); dry run by default.

Run 'paste-admin <subcommand> -h' for flags.
`;

/** Runs the CLI and resolves to the process exit code. */
export async function runAdmin(argv: string[], io: IO): Promise<number> {
  try {
    await main(argv, io);
    return 0;
  } catch (e) {
    if (e instanceof Exit) return e.code;
    throw e;
  }
}

function main(argv: string[], io: IO): void | Promise<void> {
  if (argv.length < 1) usageAndExit(io);
  const [cmd, ...args] = argv;
  switch (cmd) {
    case 'bootstrap-admin':
      return runBootstrapAdmin(args, io);
    case 'revert-token-policy':
      return runRevertTokenPolicy(args, io);
    case 'revert-conversions':
      return runRevertConversions(args, io);
    case 'mint-token':
      return runMintToken(args, io);
    case 'list-tokens':
      return runListTokens(args, io);
    case 'revoke-token':
      return runRevokeToken(args, io);
    case 'list-users':
      return runListUsers(args, io);
    case 'deactivate-user':
      return runSetActive(args, false, io);
    case 'reactivate-user':
      return runSetActive(args, true, io);
    case 'grant-admin':
      return runSetAdmin(args, true, io);
    case 'revoke-admin':
      return runSetAdmin(args, false, io);
    case 'relink-user':
      return runRelink(args, io);
    case 'adopt-user':
      return runAdopt(args, io);
    case 'continuous-protection':
      return runContinuousProtection(args, io);
    case 'migrate-objects':
      return runMigrateObjects(args, io);
    case 'apply-default-expiry':
      return runApplyDefaultExpiry(args, io);
    case '-h':
    case '--help':
    case 'help':
      return usageAndExit(io);
    default:
      io.stderr.write(`paste-admin: unknown subcommand ${goQuote(cmd)}\n\n`);
      return usageAndExit(io);
  }
}

function usageAndExit(io: IO): never {
  io.stderr.write(USAGE);
  throw new Exit(2);
}

export function fatal(io: IO, code: number, msg: string): never {
  io.stderr.write(msg + '\n');
  throw new Exit(code);
}

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function openStore(dataDir: string, io: IO): Store {
  if (dataDir === '') fatal(io, 2, '--data-dir required (or set DATA_DIR)');
  try {
    return Store.open(dataDir);
  } catch (e) {
    fatal(io, 1, `open storage: ${errText(e)}`);
  }
}

export function withStore<T>(dataDir: string, io: IO, fn: (st: Store) => T): T {
  const st = openStore(dataDir, io);
  try {
    return fn(st);
  } finally {
    st.close();
  }
}

function runBootstrapAdmin(args: string[], io: IO): void {
  const fs = new FlagSet('bootstrap-admin', io.stderr);
  const dataDir = fs.string('data-dir', io.env.DATA_DIR ?? '', 'data directory (SQLite + blobs)');
  const username = fs.string('username', 'local-admin', 'admin username (forms id local:<username>)');
  const display = fs.string('name', 'Local Admin', 'display name');
  fs.parse(args);

  withStore(dataDir(), io, (st) => {
    let u: User;
    try {
      u = st.ensureLocalAdmin(username(), display());
    } catch (e) {
      fatal(io, 1, `ensure admin: ${errText(e)}`);
    }
    io.stdout.write(`admin user ready: id=${u.id} username=${u.username} is_admin=${u.isAdmin}\n`);
  });
}

function runMintToken(args: string[], io: IO): void {
  const fs = new FlagSet('mint-token', io.stderr);
  const dataDir = fs.string('data-dir', io.env.DATA_DIR ?? '', 'data directory');
  const user = fs.string('user', '', 'user id (e.g. local:local-admin) or username');
  const name = fs.string('name', '', 'human-readable token label');
  const expiry = fs.string('expires-at', '', 'RFC3339 timestamp or never (default TOKEN_EXPIRY_DAYS, 90 days)');
  const scopes = fs.string('scopes', 'read,write', 'comma-separated read,write scopes, or provision alone');
  fs.parse(args);

  if (user() === '') fatal(io, 2, '--user required');

  withStore(dataDir(), io, (st) => {
    // Accept either a full id ("local:foo") or a bare username; the latter
    // is friendlier at the command line for OAuth users whose numeric IDs
    // the operator wouldn't have memorised.
    let target: string;
    try {
      target = resolveUser(st, user());
    } catch (e) {
      fatal(io, 1, `lookup user: ${errText(e)}`);
    }
    let label = name().trim();
    if (label === '') label = 'cli-minted';
    const raw = newToken();
    try {
      createAPIToken(st, target, label, raw, parseTokenPolicy(expiry(), scopes(), tokenExpiryDays(io.env), Date.now(), true));
    } catch (e) {
      fatal(io, 1, `store token: ${errText(e)}`);
    }
    // Raw token on stdout, single line — scriptable. Anything else goes to
    // stderr so `paste-admin mint-token ... > token.txt` captures just the
    // token.
    io.stderr.write(`minted token user=${target} name=${label}\n`);
    io.stdout.write(raw + '\n');
  });
}

function runListUsers(args: string[], io: IO): void {
  const fs = new FlagSet('list-users', io.stderr);
  const dataDir = fs.string('data-dir', io.env.DATA_DIR ?? '', 'data directory');
  fs.parse(args);

  withStore(dataDir(), io, (st) => {
    let users: User[];
    try {
      users = st.listUsers();
    } catch (e) {
      fatal(io, 1, `list users: ${errText(e)}`);
    }
    const row = (id: string, username: string, admin: string, source: string, state: string) =>
      `${padRight(id, 32)}  ${padRight(username, 20)}  ${padRight(admin, 6)}  ${padRight(source, 8)}  ${padRight(state, 8)}\n`;
    io.stdout.write(row('ID', 'USERNAME', 'ADMIN', 'SOURCE', 'STATE'));
    for (const u of users) {
      io.stdout.write(row(u.id, u.username, String(u.isAdmin), u.source, isActive(u) ? 'active' : 'inactive'));
    }
  });
}

function lookup(fn: () => User): User | null {
  try {
    return fn();
  } catch (e) {
    if (e instanceof NotFoundError) return null;
    throw e;
  }
}

/**
 * Maps a --user value to a canonical storage id. The value may be an exact
 * storage id ("local:foo" or a bare numeric GitLab id like "12345") or a
 * username. Because local usernames can themselves be numeric, a bare value
 * like "42" can match BOTH an OAuth user whose id is "42" and a local user
 * whose username is "42" (id "local:42"). When those are two different
 * accounts the input is ambiguous and we refuse rather than silently act on
 * the wrong one — the caller must pass the explicit id form ("local:42"). A
 * single match (or both resolving to the same row) resolves cleanly.
 * Throws NotFoundError when nothing matches.
 */
export function resolveUser(st: Store, user: string): string {
  const byId = lookup(() => st.getUser(user));
  const byName = lookup(() => st.getUserByUsername(user.toLowerCase()));
  if (byId && byName && byId.id !== byName.id) {
    throw new Error(
      `ambiguous --user ${goQuote(user)}: matches both user id ${goQuote(byId.id)} ` +
        `and username ${goQuote(byName.username)} (id ${goQuote(byName.id)}); pass the explicit id form`,
    );
  }
  if (byId) return byId.id;
  if (byName) return byName.id;
  throw new NotFoundError();
}

function runSetActive(args: string[], active: boolean, io: IO): void {
  const fs = new FlagSet(active ? 'reactivate-user' : 'deactivate-user', io.stderr);
  const dataDir = fs.string('data-dir', io.env.DATA_DIR ?? '', 'data directory');
  const user = fs.string('user', '', 'user id (e.g. local:local-admin) or username');
  fs.parse(args);

  if (user() === '') fatal(io, 2, '--user required');

  withStore(dataDir(), io, (st) => {
    let target: string;
    try {
      target = resolveUser(st, user());
    } catch (e) {
      fatal(io, 1, `lookup user: ${errText(e)}`);
    }
    try {
      st.setUserActive(target, active);
    } catch (e) {
      fatal(io, 1, `set active: ${errText(e)}`);
    }
    const verb = active ? 'reactivated (access restored)' : 'deactivated (access stopped; pastes preserved)';
    io.stdout.write(`user ${target} ${verb}\n`);
  });
}

function runSetAdmin(args: string[], isAdmin: boolean, io: IO): void {
  const fs = new FlagSet(isAdmin ? 'grant-admin' : 'revoke-admin', io.stderr);
  const dataDir = fs.string('data-dir', io.env.DATA_DIR ?? '', 'data directory');
  const user = fs.string('user', '', 'user id (e.g. local:local-admin) or username');
  fs.parse(args);

  if (user() === '') fatal(io, 2, '--user required');

  withStore(dataDir(), io, (st) => {
    let target: string;
    try {
      target = resolveUser(st, user());
    } catch (e) {
      fatal(io, 1, `lookup user: ${errText(e)}`);
    }
    try {
      st.setUserAdmin(target, isAdmin);
    } catch (e) {
      fatal(io, 1, `set admin: ${errText(e)}`);
    }
    io.stdout.write(`user ${target} is_admin=${isAdmin}\n`);
  });
}

function runRelink(args: string[], io: IO): void {
  const fs = new FlagSet('relink-user', io.stderr);
  const dataDir = fs.string('data-dir', io.env.DATA_DIR ?? '', 'data directory');
  const from = fs.string('from', '', 'the old user id whose pastes and tokens move (see list-users)');
  const to = fs.string('to', '', 'the user id they sign in as now (see list-users; e.g. gitlab.example:34)');
  const username = fs.string('username', '', 'the username the joined user keeps');
  const apply = fs.bool('apply', false, 'make the change; without it, report what would move and change nothing');
  fs.parse(args);

  if (from() === '' || to() === '' || username() === '') fatal(io, 2, '--from, --to and --username are required');

  withStore(dataDir(), io, (st) => {
    let r;
    try {
      r = st.relinkUser(from(), to(), username(), { dryRun: !apply() });
    } catch (e) {
      fatal(io, 1, `relink: ${errText(e)}`);
    }
    const verb = r.dryRun ? 'would move' : 'moved';
    io.stdout.write(
      `${verb} ${r.pastes} paste(s) and ${r.tokens} token(s) from ${from()} to ${to()} as ${goQuote(username())}` +
        '\n',
    );
    if (r.dryRun) io.stdout.write('dry run: nothing changed; add --apply to make the change\n');
  });
}

function runAdopt(args: string[], io: IO): void {
  const fs = new FlagSet('adopt-user', io.stderr);
  const dataDir = fs.string('data-dir', io.env.DATA_DIR ?? '', 'data directory');
  const user = fs.string('user', '', 'the pre-#17 user id (see list-users)');
  const issuer = fs.string('issuer', '', 'the GitLab host it is verified to belong to, e.g. gitlab.example');
  const subject = fs.string('subject', '', "the person's user id on that GitLab");
  fs.parse(args);

  if (user() === '' || issuer() === '' || subject() === '') fatal(io, 2, '--user, --issuer and --subject are required');
  withStore(dataDir(), io, (st) => {
    try {
      st.adoptUser(user(), issuer().toLowerCase(), subject());
    } catch (e) {
      fatal(io, 1, `adopt: ${errText(e)}`);
    }
    io.stdout.write(`user ${user()} is now ${issuer().toLowerCase()} user ${subject()}; sign-ins match it\n`);
  });
}

function runApplyDefaultExpiry(args: string[], io: IO): void {
  const fs = new FlagSet('apply-default-expiry', io.stderr);
  const dataDir = fs.string('data-dir', io.env.DATA_DIR ?? '', 'data directory');
  const days = fs.string('days', '90', 'days of expiry to give each permanent paste');
  const from = fs.string('from', '', 'count the days from each paste\'s "created" day or from "now" (required with --apply)');
  const apply = fs.bool('apply', false, 'set the expiries; without it, report both choices and change nothing');
  fs.parse(args);
  const n = Number(days());
  if (!Number.isInteger(n) || n < 1) fatal(io, 2, `--days must be a whole number of days, got ${goQuote(days())}`);
  if (from() !== '' && from() !== 'created' && from() !== 'now') fatal(io, 2, `--from must be created or now, got ${goQuote(from())}`);
  if (apply() && from() === '') fatal(io, 2, '--apply needs --from created or --from now');
  const out = (s: string) => io.stdout.write(s + '\n');
  const mib = (b: number) => `${(b / 1048576).toFixed(1)} MiB`;
  withStore(dataDir(), io, (st) => {
    const choices = (from() === '' ? ['created', 'now'] : [from()]) as ('created' | 'now')[];
    for (const f of choices) {
      const p = st.defaultExpiryPlan(n, f, apply());
      if (f === choices[0]) {
        out(`all pastes          ${p.all.pastes} (${mib(p.all.bytes)} with attachments)`);
        out(`permanent now       ${p.permanent.pastes} (${mib(p.permanent.bytes)})`);
      }
      out(`--from ${f.padEnd(8)}     ${p.expireNow.pastes} paste(s), ${mib(p.expireNow.bytes)}, expire at once (deleted by the next purge, within 10 minutes)`);
      for (const [o, e] of Object.entries(p.expireNowByOwner).sort((a, b) => b[1].bytes - a[1].bytes)) {
        out(`    ${o.padEnd(24)} ${String(e.pastes).padStart(6)}  ${mib(e.bytes)}`);
      }
      if (apply()) out(`applied: ${p.applied} paste(s) now expire ${n} days from ${f === 'now' ? 'now' : 'creation'}`);
    }
    if (!apply()) out('dry run: nothing changed; add --from created|now --apply to set the expiries');
  });
}

function runContinuousProtection(args: string[], io: IO): void {
  const flags = new FlagSet('continuous-protection', io.stderr);
  const dataDir = flags.string('data-dir', io.env.DATA_DIR ?? '', 'data directory');
  flags.parse(args);
  if (!dataDir()) fatal(io, 2, 'continuous-protection: -data-dir or DATA_DIR is required');
  const mode = loadConfig(io.env, { validate: false }).objectStore;
  let counts: { text: number; nonText: number; attachments: number };
  let db: Database.Database | undefined;
  try {
    db = new Database(path.join(dataDir(), DB_FILENAME), { readonly: true, fileMustExist: true });
    db.pragma('query_only = ON');
    counts = db.transaction(() => {
      const pastes = db!.prepare(`SELECT
        COALESCE(SUM(CASE WHEN kind = 'text' THEN 1 ELSE 0 END), 0) AS text,
        COALESCE(SUM(CASE WHEN kind != 'text' THEN 1 ELSE 0 END), 0) AS nonText
        FROM pastes WHERE COALESCE(storage, 'fs') = 'fs'`).get() as { text: number; nonText: number };
      const atts = db!.prepare("SELECT COUNT(*) AS n FROM attachments WHERE COALESCE(storage, 'fs') = 'fs'").get() as { n: number };
      return { ...pastes, attachments: atts.n };
    })();
  } catch (e) {
    fatal(io, 2, `continuous-protection: ${errText(e)}`);
  } finally { db?.close(); }
  const complete = mode === 's3' && counts.text + counts.nonText + counts.attachments === 0;
  io.stdout.write(
    `${complete ? 'COMPLETE' : 'INCOMPLETE'} object_store=${mode} fs text=${counts.text} non-text=${counts.nonText} attachments=${counts.attachments}\n`,
  );
  if (!complete) throw new Exit(1);
}

async function runMigrateObjects(args: string[], io: IO): Promise<void> {
  const fs = new FlagSet('migrate-objects', io.stderr);
  const includeText = fs.bool('include-text', false, 'also migrate existing text paste bodies');
  const dataDir = fs.string('data-dir', io.env.DATA_DIR ?? '', 'data directory');
  const apply = fs.bool('apply', false, 'upload, verify and flip each row; without it, report what would move and change nothing');
  const removeLocal = fs.bool('remove-local', false, "also delete local copies of rows already on s3, re-verifying each object first");
  fs.parse(args);

  // The object store comes from the same env the server reads (OBJECT_STORE
  // need not be s3 yet: the bytes can move before the server switches).
  let objects: ObjectStore | null = null;
  if (io.objects !== undefined) {
    objects = io.objects;
  } else if (apply()) {
    let cfg;
    try {
      cfg = loadConfig(io.env, { validate: false });
      validateObjectStore({ objectStore: 's3', s3: cfg.s3 });
    } catch (e) {
      fatal(io, 2, `migrate-objects: ${errText(e)}`);
    }
    objects = objectStoreFor({ objectStore: 's3', s3: cfg.s3 });
  }
  if (apply() && !objects) fatal(io, 2, 'migrate-objects: --apply needs the object store settings (S3_*)');

  const st = openStore(dataDir(), io);
  let rep;
  try {
    rep = await migrateObjects(st, objects, { apply: apply(), removeLocal: removeLocal(), includeText: includeText(), out: (l) => io.stdout.write(l + '\n') });
  } catch (e) {
    fatal(io, 1, `migrate-objects: ${errText(e)}`);
  } finally {
    st.close();
  }
  const out = (s: string) => io.stdout.write(s + '\n');
  if (!apply()) {
    out(`would migrate ${rep.candidates} row(s), ${rep.candidateBytes} bytes`);
    if (removeLocal()) {
      out(`would remove ${rep.localCopies} local cop(ies) of rows already on s3, ${rep.localCopyBytes} bytes, each after re-verifying its object`);
    }
    out('dry run: nothing changed; add --apply to make the change');
    return;
  }
  out(`migrated ${rep.migrated} of ${rep.candidates} row(s), ${rep.migratedBytes} bytes; ${rep.changed} changed meanwhile; ${rep.failures.length} failed`);
  if (removeLocal()) out(`removed ${rep.localRemoved} of ${rep.localCopies} local cop(ies), ${rep.localRemovedBytes} bytes`);
  if (rep.failures.length) fatal(io, 1, `migrate-objects: ${rep.failures.length} row(s) failed verification and were left as they were; re-run after fixing`);
}

function runRevertConversions(args: string[], io: IO): void {
  const flags = new FlagSet('revert-conversions', io.stderr);
  const dataDir = flags.string('data-dir', io.env.DATA_DIR ?? '', 'data directory; stop the app before reverting');
  flags.parse(args);
  if (!dataDir()) fatal(io, 2, '--data-dir required (or set DATA_DIR)');
  let db: Database.Database | undefined;
  try {
    db = new Database(path.join(dataDir(), DB_FILENAME), { fileMustExist: true });
    conversionsDown(db);
  } catch (e) {
    fatal(io, 1, `revert conversions: ${errText(e)}`);
  } finally {
    db?.close();
  }
  io.stdout.write('conversions reverted to the paste#9 table; every job kept in conversions_parked\n');
}
