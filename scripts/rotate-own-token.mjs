#!/usr/bin/env node
// Same-principal renewal of a non-expiring read+write Paste API token, over the public API
// only (GET /api/me, GET/POST /api/tokens, DELETE /api/tokens/{hash}). No admin rights and
// no database access: the account renews itself with the token it already holds.
//
//   PASTE_URL=https://paste.example PASTE_API_TOKEN="$CURRENT" \
//     node scripts/rotate-own-token.mjs mint --out rotation.json
//       Reserves rotation.json (new, mode 0600) before minting, mints a replacement with
//       the same name and scopes, saves it there at once, then checks the overlap: both
//       tokens sign in as the same account and are listed for it. If a check fails, the
//       replacement is revoked again and the file removed.
//
//   PASTE_URL=https://paste.example \
//     node scripts/rotate-own-token.mjs retire --from rotation.json --consumer-reloaded
//       After the consumer runs on the new token (the caller confirms that with
//       --consumer-reloaded): revokes the previous token with the new one, read from
//       the file, and checks it is gone.
//
// stdout gets one JSON summary on success; stderr one fixed diagnostic on failure.
// Neither ever contains a token or text taken from a response.
import { createHash } from 'node:crypto';
import { closeSync, openSync, rmSync, readFileSync, writeSync } from 'node:fs';

/** Paste rewrites a token's last_used at most once a minute (store.ts, paste#11). */
export const LAST_USED_GRANULARITY_MS = 60_000;
/** How long after the mint the previous token may be retired, by the server's clock. */
export const MIN_OVERLAP_MS = 2 * LAST_USED_GRANULARITY_MS;

export class RotationError extends Error {}

export const sha256 = (raw) => createHash('sha256').update(raw, 'utf8').digest('hex');
const prefix = (hash) => hash.slice(0, 12);
const HASH = /^[0-9a-f]{64}$/;
const isHash = (v) => typeof v === 'string' && HASH.test(v);
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const TOKEN = /^[\x21-\x7e]{16,512}$/;
const SCOPES = new Set(['read', 'write']);

export function checkToken(raw, what) {
  if (typeof raw !== 'string' || !TOKEN.test(raw)) throw new RotationError(`${what} is not a well-formed token`);
  return raw;
}
const time = (v, what) => {
  if (typeof v !== 'string' || !TIME.test(v)) throw new RotationError(`${what} is not a valid time`);
  const ms = Date.parse(v);
  // The round trip rejects what Date.parse accepts or rolls over: month 13, 30 February.
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== v.replace('Z', '.000Z'))
    throw new RotationError(`${what} is not a valid time`);
  return ms;
};

/** One API call. Redirects are refused, so a request never lands anywhere but `path`. */
export function client(fetchFn, base) {
  return async (token, method, path, body, expected = [200]) => {
    let res;
    try {
      res = await fetchFn(new URL(path, base), {
        method,
        redirect: 'error',
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new RotationError(`${method} ${path.split('/').slice(0, 3).join('/')} failed to connect`);
    }
    // Only the status and fixed words reach a diagnostic, never a body or a hash.
    const route = `${method} ${path.replace(/[0-9a-f]{64}/, '<hash>')}`;
    if (!expected.includes(res.status)) throw new RotationError(`${route} answered ${res.status}`);
    const serverNow = Date.parse(res.headers.get('date') ?? '');
    if (res.status === 204) return { data: null, serverNow };
    let data;
    try {
      data = JSON.parse(await res.text());
    } catch {
      throw new RotationError(`${route} answered a body that is not JSON`);
    }
    return { data, serverNow };
  };
}

export async function whoami(api, token) {
  const { data } = await api(token, 'GET', '/api/me');
  if (data?.authenticated !== true || typeof data.username !== 'string') throw new RotationError('token is not signed in');
  return data.username;
}

/** The caller's tokens, each checked for the fields the rotation relies on. */
export async function tokens(api, token) {
  const { data, serverNow } = await api(token, 'GET', '/api/tokens');
  if (!Array.isArray(data?.tokens)) throw new RotationError('token list has an unexpected shape');
  const list = data.tokens.map((t) => {
    if (!isHash(t?.hash) || typeof t.user_id !== 'string' || !Array.isArray(t.scopes) || !t.scopes.every((s) => typeof s === 'string'))
      throw new RotationError('token list has an unexpected shape');
    return {
      hash: t.hash,
      user_id: t.user_id,
      name: typeof t.name === 'string' ? t.name : '',
      scopes: [...t.scopes].sort(),
      created: time(t.created_at, 'created_at'),
      last_used: t.last_used === undefined ? null : time(t.last_used, 'last_used'),
      never_expires: t.expires_at === null,
    };
  });
  return { list, serverNow };
}

/**
 * Mint the replacement and prove the overlap. `save(token, previousHash, newHash)` runs
 * right after the mint, before any check, so the new token is never only in memory. On a
 * failed check the replacement is revoked with the current token.
 */
export async function mint({ fetchFn = fetch, base, token, save }) {
  checkToken(token, 'PASTE_API_TOKEN');
  const api = client(fetchFn, base);
  const oldHash = sha256(token);
  const username = await whoami(api, token);
  const old = (await tokens(api, token)).list.find((t) => t.hash === oldHash);
  if (!old) throw new RotationError('the current token is not listed for its own account');
  if (!old.never_expires)
    throw new RotationError('the current token expires; a token cannot mint one that outlives it, so an admin must reissue it');
  if (old.scopes.join() !== 'read,write' || !old.scopes.every((s) => SCOPES.has(s)))
    throw new RotationError('only a read+write token can renew itself');
  const name = old.name.trim() || 'account';

  let minted;
  try {
    ({ data: minted } = await api(token, 'POST', '/api/tokens', { name, scopes: old.scopes, expires_at: 'never' }, [201]));
  } catch (e) {
    // The request may have reached the server and minted a token whose answer was lost.
    if (e instanceof RotationError && e.message.endsWith('failed to connect'))
      throw new RotationError(`mint outcome unknown; list the account's tokens and revoke any created after ${prefix(oldHash)} that you do not recognise`);
    throw e;
  }
  // From here a token may exist on the server: every failure revokes it by its hash.
  const newHash = isHash(minted?.hash) && minted.hash !== oldHash ? minted.hash : null;
  if (!newHash) {
    throw new RotationError(
      `mint answered without a usable hash; list the account's tokens and revoke any created after ${prefix(oldHash)} that you do not recognise`,
    );
  }
  let saved = false;
  try {
    const raw = checkToken(minted.token, 'the minted token');
    if (sha256(raw) !== newHash) throw new RotationError('mint returned an inconsistent token');
    await save(raw, oldHash, newHash);
    saved = true;
    if ((await whoami(api, raw)) !== username) throw new RotationError('new token belongs to another account');
    const after = (await tokens(api, raw)).list;
    const o = after.find((t) => t.hash === oldHash);
    const n = after.find((t) => t.hash === newHash);
    if (!o || !n) throw new RotationError('both tokens must be listed during the overlap');
    if (o.user_id !== n.user_id) throw new RotationError('tokens are on different accounts');
    if (n.scopes.join() !== old.scopes.join() || !n.never_expires || n.name !== name)
      throw new RotationError('new token differs from the current token');
    if ((await whoami(api, token)) !== username) throw new RotationError('current token stopped working during the overlap');
    return {
      step: 'minted', username, user_id: n.user_id, previous: prefix(oldHash), current: prefix(newHash), overlap: true,
    };
  } catch (e) {
    // Do not leave a live credential nobody will use: revoke it with the current token.
    // A 204 or 404 from DELETE settles it; the list afterwards is a check, and only a
    // token still listed there counts as a failed revocation.
    let revoked = false;
    try {
      await api(token, 'DELETE', `/api/tokens/${newHash}`, undefined, [204, 404]);
      revoked = true;
      const left = (await tokens(api, token)).list;
      if (left.some((t) => t.hash === newHash)) revoked = false;
    } catch {
      // revoked stays as the DELETE answer left it
    }
    if (!revoked) {
      const why = e instanceof RotationError ? e.message : 'unexpected failure';
      const where = saved ? 'it is still saved in the --out file' : 'it was not saved; revoke it from the account page';
      throw new RotationError(`${why}; revoking the new token ${prefix(newHash)} also failed, ${where}`);
    }
    if (e && typeof e === 'object') e.rolledBack = true;
    throw e;
  }
}

/** Revoke the previous token with the new one, both named by the mint's saved record. */
export async function retire({ fetchFn = fetch, base, record, consumerReloaded }) {
  if (consumerReloaded !== true)
    throw new RotationError('confirm with --consumer-reloaded that the consumer now runs on the new token');
  const token = checkToken(record?.PASTE_API_TOKEN, 'the saved token');
  const newHash = sha256(token);
  if (record.current_hash !== newHash) throw new RotationError('the saved record does not match its token');
  const previousHash = record.previous_hash;
  if (!isHash(previousHash) || previousHash === newHash) throw new RotationError('the saved record has no valid previous hash');

  const api = client(fetchFn, base);
  const username = await whoami(api, token);
  const { list, serverNow } = await tokens(api, token);
  const current = list.find((t) => t.hash === newHash);
  const old = list.find((t) => t.hash === previousHash);
  if (!current) throw new RotationError('the new token is not listed for its own account');
  if (!old) throw new RotationError('the previous token is not listed for this account; nothing to retire');
  if (old.user_id !== current.user_id) throw new RotationError('tokens are on different accounts');
  if (old.created > current.created) throw new RotationError('the previous token is newer than the new one');
  if (!Number.isFinite(serverNow)) throw new RotationError('the server sent no Date header');
  if (serverNow < current.created + MIN_OVERLAP_MS)
    throw new RotationError('wait at least 2 minutes after minting, by the server clock');
  // A signal, not a proof: Paste records a use at most once a minute.
  if (old.last_used !== null && old.last_used > current.created)
    throw new RotationError('the previous token was used after the mint; the consumer has not switched');

  await api(token, 'DELETE', `/api/tokens/${previousHash}`, undefined, [204]);
  const left = (await tokens(api, token)).list;
  if (left.some((t) => t.hash === previousHash)) throw new RotationError('previous token is still listed after revoking');
  return { step: 'retired', username, revoked: prefix(previousHash), current: prefix(newHash) };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

export function baseUrl() {
  const raw = process.env.PASTE_URL ?? '';
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new RotationError('set PASTE_URL to the Paste base URL');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new RotationError('PASTE_URL must use https');
  return url;
}

async function main() {
  const base = baseUrl();
  const step = process.argv[2];
  if (step === 'mint') {
    const out = arg('--out');
    if (!out) throw new RotationError('mint needs --out <file>');
    // Reserved before the mint: an existing path fails here, with nothing minted.
    let fd;
    try {
      fd = openSync(out, 'wx', 0o600);
    } catch {
      throw new RotationError('--out must name a file that does not exist yet');
    }
    let saved = false;
    try {
      const summary = await mint({
        base,
        token: process.env.PASTE_API_TOKEN,
        save: (raw, previous, current) => {
          writeSync(fd, JSON.stringify({ PASTE_API_TOKEN: raw, previous_hash: previous, current_hash: current }) + '\n');
          saved = true;
        },
      });
      closeSync(fd);
      console.log(JSON.stringify({ ...summary, out }));
    } catch (e) {
      closeSync(fd);
      // Keep the file only while it holds a live token that could not be revoked.
      if (!saved || e.rolledBack) rmSync(out, { force: true });
      throw e;
    }
  } else if (step === 'retire') {
    const from = arg('--from');
    if (!from) throw new RotationError('retire needs --from <file written by mint>');
    let record;
    try {
      record = JSON.parse(readFileSync(from, 'utf8'));
    } catch {
      throw new RotationError('--from is not a readable mint record');
    }
    console.log(JSON.stringify(await retire({ base, record, consumerReloaded: process.argv.includes('--consumer-reloaded') })));
  } else {
    throw new RotationError('usage: rotate-own-token.mjs mint --out <file> | retire --from <file> --consumer-reloaded');
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(JSON.stringify({ error: e instanceof RotationError ? e.message : 'unexpected failure' }));
    process.exit(1);
  });
}
