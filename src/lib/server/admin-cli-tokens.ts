// The token subcommands of paste-admin (see admin-cli.ts for the entry point and the rest).
import Database from 'better-sqlite3';
import path from 'node:path';
import { errText, fatal, resolveUser, withStore, type IO } from './admin-cli';
import { FlagSet, padRight } from './goflag';
import { DB_FILENAME } from './storage/store';
import { tokenPolicyDown } from './storage/token-migration';

/** How much of a token's hash the list shows. The hash is not the token and cannot be used as one. */
const HASH_SHOWN = 12;
const stamp = (d: Date | null, none: string): string => (d ? d.toISOString().replace('.000Z', 'Z') : none);
/**
 * A token name as one quoted word. Account holders choose names, so a name is never printed
 * raw: a line break or a terminal control sequence in it could draw a row that is not there.
 */
const shown = (name: string): string =>
  JSON.stringify(name).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);

export function runListTokens(args: string[], io: IO): void {
  const fs = new FlagSet('list-tokens', io.stderr);
  const dataDir = fs.string('data-dir', io.env.DATA_DIR ?? '', 'data directory');
  const user = fs.string('user', '', 'user id (e.g. local:local-admin) or username');
  const full = fs.bool('full-hash', false, 'print whole hashes, for two tokens that share the first 12 characters');
  fs.parse(args);
  if (user() === '') fatal(io, 2, '--user required');

  withStore(dataDir(), io, (st) => {
    let target: string;
    try {
      target = resolveUser(st, user());
    } catch (e) {
      fatal(io, 1, `lookup user: ${errText(e)}`);
    }
    const rows = st.listTokens(target).map((t) => [
      full() ? t.hash : t.hash.slice(0, HASH_SHOWN),
      shown(t.name),
      t.scopes.join(','),
      stamp(t.expiresAt, 'never'),
      stamp(t.createdAt, '-'),
      stamp(t.lastUsed, 'never'),
    ]);
    const table = [['HASH', 'NAME', 'SCOPES', 'EXPIRES', 'CREATED', 'LAST USED'], ...rows];
    const width = (col: number) => Math.max(...table.map((r) => r[col]!.length));
    for (const r of table) io.stdout.write(r.map((cell, col) => (col === r.length - 1 ? cell : padRight(cell, width(col)))).join('  ') + '\n');
  });
}

export function runRevokeToken(args: string[], io: IO): void {
  const fs = new FlagSet('revoke-token', io.stderr);
  const dataDir = fs.string('data-dir', io.env.DATA_DIR ?? '', 'data directory');
  const user = fs.string('user', '', 'user id (e.g. local:local-admin) or username');
  const hash = fs.string('hash', '', 'start of the token hash, as list-tokens prints it (8 characters or more)');
  fs.parse(args);
  if (user() === '') fatal(io, 2, '--user required');
  const prefix = hash().trim().toLowerCase();
  if (!/^[0-9a-f]{8,64}$/.test(prefix)) fatal(io, 2, '--hash required: 8 or more characters of the token hash, from list-tokens');

  withStore(dataDir(), io, (st) => {
    let target: string;
    try {
      target = resolveUser(st, user());
    } catch (e) {
      fatal(io, 1, `lookup user: ${errText(e)}`);
    }
    let out: ReturnType<typeof st.deleteTokenByHashPrefix>;
    try {
      out = st.deleteTokenByHashPrefix(target, prefix);
    } catch (e) {
      fatal(io, 1, `revoke token: ${errText(e)}`);
    }
    if (out === 0) fatal(io, 1, `revoke token: no token of ${target} has a hash starting with ${prefix}`);
    if (typeof out === 'number') {
      fatal(io, 1, `revoke token: ${out} tokens of ${target} have a hash starting with ${prefix}; give more characters (list-tokens --full-hash)`);
    }
    io.stdout.write(`revoked token user=${target} name=${shown(out.name)} hash=${out.hash.slice(0, HASH_SHOWN)}\n`);
  });
}

export function runRevertTokenPolicy(args: string[], io: IO): void {
  const flags = new FlagSet('revert-token-policy', io.stderr);
  const dataDir = flags.string('data-dir', io.env.DATA_DIR ?? '', 'data directory; stop the app before reverting');
  flags.parse(args);
  if (!dataDir()) fatal(io, 2, '--data-dir required (or set DATA_DIR)');
  let db: Database.Database | undefined;
  let deleted = 0;
  try {
    db = new Database(path.join(dataDir(), DB_FILENAME), { fileMustExist: true });
    deleted = tokenPolicyDown(db);
  } catch (e) {
    fatal(io, 1, `revert token policy: ${errText(e)}`);
  } finally {
    db?.close();
  }
  io.stdout.write('token policy reverted; token hashes and usage preserved\n');
  if (deleted > 0) io.stdout.write(`deleted ${deleted} provisioning token(s): without scopes they would have become read/write tokens\n`);
}
