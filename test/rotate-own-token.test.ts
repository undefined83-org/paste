// scripts/rotate-own-token.mjs against the real request pipeline (bearer auth, scope
// gate, self-token routes): a non-expiring token renews itself, both work during the
// overlap, a failed mint is rolled back, and the old token is revoked only by the new
// one, by the server's clock, after the caller confirms the consumer switched.
import { describe, expect, it } from 'vitest';
import { callPipeline, newTestApp } from './helpers';
import { newToken } from '../src/lib/server/id';
import { createAPIToken, hashToken } from '../src/lib/server/auth/token';
import { mint, retire, RotationError, MIN_OVERLAP_MS } from '../scripts/rotate-own-token.mjs';

const base = 'http://test.local';
type Hook = (path: string, method: string, res: Response) => Response | Promise<Response>;

/** fetch through the real pipeline, with the server's Date header at `skewMs` from now. */
function pipelineFetch(opts: { skewMs?: number; hook?: Hook; seen?: RequestInit[] } = {}) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    opts.seen?.push(init ?? {});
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

function rig(expiresAt: Date | null = null, scopes: ('read' | 'write')[] = ['read', 'write']) {
  const a = newTestApp();
  a.store.upsertUser({ id: 'local:agent', username: 'agent' });
  a.store.upsertUser({ id: 'local:other', username: 'other' });
  const raw = newToken();
  createAPIToken(a.store, 'local:agent', 'agent-runtime', raw, { expiresAt, scopes });
  const otherRaw = newToken();
  createAPIToken(a.store, 'local:other', 'other', otherRaw, { expiresAt: null, scopes: ['read', 'write'] });
  return { ...a, raw, otherRaw };
}
const works = (token: string) => callPipeline('GET', '/api/me', { headers: { authorization: `Bearer ${token}` } })
  .then(async (r) => (await r.json()).authenticated as boolean);
const later = pipelineFetch({ skewMs: MIN_OVERLAP_MS + 5_000 });

async function minted(raw: string) {
  let record: Record<string, string> = {};
  const summary = await mint({ fetchFn: pipelineFetch(), base, token: raw, save: (t: string, previous: string, current: string) => {
    record = { PASTE_API_TOKEN: t, previous_hash: previous, current_hash: current };
  } });
  return { summary, record };
}

describe('rotate-own-token', () => {
  it('mints a same-principal replacement, overlaps, then retires the old token', async () => {
    const { raw, store } = rig();
    const seen: RequestInit[] = [];
    let record: Record<string, string> = {};
    const summary = await mint({ fetchFn: pipelineFetch({ seen }), base, token: raw, save: (t: string, p: string, c: string) => {
      record = { PASTE_API_TOKEN: t, previous_hash: p, current_hash: c };
    } });
    expect(seen.every((i) => i.redirect === 'error')).toBe(true);
    expect(record.previous_hash).toBe(hashToken(raw));
    expect(record.current_hash).toBe(hashToken(record.PASTE_API_TOKEN));
    expect(summary).toMatchObject({ step: 'minted', username: 'agent', user_id: 'local:agent', overlap: true });
    expect(JSON.stringify(summary)).not.toContain(record.PASTE_API_TOKEN);
    expect(store.lookupToken(record.current_hash)).toMatchObject({ userId: 'local:agent', name: 'agent-runtime', expiresAt: null });
    expect(await works(raw)).toBe(true);
    expect(await works(record.PASTE_API_TOKEN)).toBe(true);

    await expect(retire({ fetchFn: later, base, record, consumerReloaded: false })).rejects.toThrow(/--consumer-reloaded/);
    // The server's clock decides, not the caller's: a fast client clock does not help.
    await expect(retire({ fetchFn: pipelineFetch(), base, record, consumerReloaded: true })).rejects.toThrow(/wait at least 2 minutes/);
    // The pair comes from the mint's record: its token must be the record's current hash.
    await expect(retire({ fetchFn: later, base, record: { ...record, current_hash: record.previous_hash }, consumerReloaded: true }))
      .rejects.toThrow(/does not match its token/);

    const done = await retire({ fetchFn: later, base, record, consumerReloaded: true });
    expect(done).toMatchObject({ step: 'retired', username: 'agent', revoked: record.previous_hash.slice(0, 12) });
    expect(await works(raw)).toBe(false);
    expect(await works(record.PASTE_API_TOKEN)).toBe(true);
    await expect(retire({ fetchFn: later, base, record, consumerReloaded: true })).rejects.toThrow(/nothing to retire/);
  });

  it('refuses to retire while the old token is still used', async () => {
    const { raw, store } = rig();
    const { record } = await minted(raw);
    const mintedAt = store.lookupToken(record.current_hash).createdAt.getTime();
    (store as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db
      .prepare('UPDATE api_tokens SET last_used=? WHERE hash=?').run(Math.floor(mintedAt / 1000) + 90, record.previous_hash);
    await expect(retire({ fetchFn: pipelineFetch({ skewMs: 5 * MIN_OVERLAP_MS }), base, record, consumerReloaded: true }))
      .rejects.toThrow(/has not switched/);
    expect(await works(raw)).toBe(true);
  });

  it('revokes the replacement again when a check after the mint fails', async () => {
    const { raw, store } = rig();
    let saved = '';
    let posted = false;
    const failing = pipelineFetch({ hook: (path, method, res) => {
      if (method === 'POST') posted = true;
      // The first overlap check after the mint sees a broken answer.
      return posted && path === '/api/me' && method === 'GET' ? new Response('<html>', { status: 502 }) : res;
    } });
    const failed = await mint({ fetchFn: failing, base, token: raw, save: (t: string) => { saved = t; } }).catch((e) => e);
    expect(failed).toBeInstanceOf(RotationError);
    expect(failed.rolledBack).toBe(true);
    expect(saved).not.toBe('');
    expect(failed.message).not.toContain(saved);
    expect(await works(saved)).toBe(false);
    expect(store.listTokens('local:agent').map((t) => t.name)).toEqual(['agent-runtime']);
    expect(await works(raw)).toBe(true);
  });

  it('refuses redirects, malformed answers and ineligible tokens without leaking them', async () => {
    const { raw, otherRaw } = rig();
    const redirect = pipelineFetch({ hook: () => new Response(null, { status: 307, headers: { location: '/api/tokens/x' } }) });
    await expect(mint({ fetchFn: redirect, base, token: raw, save: () => {} })).rejects.toThrow(/answered 307/);
    const echo = pipelineFetch({ hook: async (path, method, res) => {
      if (path !== '/api/tokens' || method !== 'GET') return res;
      const body = await res.json();
      body.tokens[0].last_used = raw;
      return Response.json(body);
    } });
    const err = await mint({ fetchFn: echo, base, token: raw, save: () => {} }).catch((e) => e);
    expect(err).toBeInstanceOf(RotationError);
    expect(err.message).not.toContain(raw);

    const { record } = await minted(raw);
    // Another account's hash is not listed for this account, so it is never revoked.
    await expect(retire({ fetchFn: later, base, record: { ...record, previous_hash: hashToken(otherRaw) }, consumerReloaded: true }))
      .rejects.toThrow(/nothing to retire/);
    expect(await works(otherRaw)).toBe(true);

    await expect(mint({ fetchFn: pipelineFetch(), base, token: rig(new Date(Date.now() + 86_400_000)).raw, save: () => {} }))
      .rejects.toThrow(/expires/);
    await expect(mint({ fetchFn: pipelineFetch(), base, token: rig(null, ['read']).raw, save: () => {} }))
      .rejects.toThrow(/read\+write/);
    await expect(mint({ fetchFn: pipelineFetch(), base, token: 'bad\ntoken-with-newline', save: () => {} }))
      .rejects.toThrow(/not a well-formed token/);
  });
  it('revokes the replacement when saving it fails, and when only the check after the revoke fails', async () => {
    const { raw, store } = rig();
    const full = await mint({ fetchFn: pipelineFetch(), base, token: raw, save: () => { throw new Error('ENOSPC'); } }).catch((e) => e);
    expect(full.rolledBack).toBe(true);
    expect(store.listTokens('local:agent').map((t) => t.name)).toEqual(['agent-runtime']);

    // DELETE answers 204, then the list that would confirm it fails: still rolled back.
    let posted = false;
    let deleted = false;
    const flaky = pipelineFetch({ hook: (path, method, res) => {
      if (method === 'POST') posted = true;
      if (method === 'DELETE') deleted = true;
      if (posted && !deleted && path === '/api/me') return new Response('<html>', { status: 502 });
      return deleted && path === '/api/tokens' ? new Response('<html>', { status: 502 }) : res;
    } });
    const failed = await mint({ fetchFn: flaky, base, token: raw, save: () => {} }).catch((e) => e);
    expect(failed.rolledBack).toBe(true);
    expect(store.listTokens('local:agent').map((t) => t.name)).toEqual(['agent-runtime']);
  });

  it('says the mint outcome is unknown when its answer is lost', async () => {
    const { raw } = rig();
    const base0 = pipelineFetch();
    const lost = (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await base0(input, init);
      if (init?.method === 'POST') throw new TypeError('fetch failed');
      return res;
    }) as typeof fetch;
    await expect(mint({ fetchFn: lost, base, token: raw, save: () => {} })).rejects.toThrow(/mint outcome unknown/);
  });

  it('rejects impossible dates and non-string hashes in the token list', async () => {
    const { raw } = rig();
    const { record } = await minted(raw);
    for (const bad of ['2026-13-01T00:00:00Z', '2026-02-30T00:00:00Z']) {
      const dated = pipelineFetch({ skewMs: MIN_OVERLAP_MS + 5_000, hook: async (path, method, res) => {
        if (path !== '/api/tokens' || method !== 'GET') return res;
        const body = await res.json();
        for (const t of body.tokens) t.created_at = bad;
        return Response.json(body);
      } });
      await expect(retire({ fetchFn: dated, base, record, consumerReloaded: true })).rejects.toThrow(/not a valid time/);
    }
    await expect(retire({ fetchFn: later, base, record: { ...record, previous_hash: [record.previous_hash] as unknown as string }, consumerReloaded: true }))
      .rejects.toThrow(/no valid previous hash/);
    expect(await works(raw)).toBe(true);
  });
});
