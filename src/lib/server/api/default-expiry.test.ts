// paste#11 (operator 2026-10-09): API and MCP creates without expires_in expire in 90 days;
// the web form keeps its own choice (30 days preselected); an explicit value, including
// `permanent`, still wins; edits leave an unnamed expiry as it is.
import { describe, expect, it } from 'vitest';
import { ALICE_U1, call, json, jsonInit, multipartBody, newTestApp } from '../../../../test/helpers';
import type { PasteResp } from './api';
import { DEFAULT_EXPIRY_MS, createExpiry, parseExpiry } from './expiry';
import { McpServer } from '../mcp/server';
import { newStore } from '../storage/testutil';

const DAY = 24 * 3_600_000;
// Both stamps are whole seconds taken a moment apart, so a create that crosses a second
// boundary is up to 1 s short of the exact span; round to the day.
const daysLeft = (r: PasteResp) => Math.round((Date.parse(r.expires_at!) - Date.parse(r.created_at)) / DAY);

describe('default expiry (paste#11)', () => {
  it('createExpiry: empty is 90 days; anything named is parsed as before', () => {
    expect(DEFAULT_EXPIRY_MS).toBe(90 * DAY);
    expect(createExpiry(undefined)).toBe(90 * DAY);
    expect(createExpiry(null)).toBe(90 * DAY);
    expect(createExpiry('  ')).toBe(90 * DAY);
    expect(createExpiry('permanent')).toBe(0);
    expect(createExpiry('30d')).toBe(30 * DAY);
    expect(parseExpiry('90d')).toBe(90 * DAY);
    expect(parseExpiry('')).toBe(0); // edits: no value = no change
  });

  it('REST creates (JSON, raw, multipart) without expires_in expire in 90 days; permanent stays permanent', async () => {
    newTestApp();
    const j = await json<PasteResp>(await call('POST', '/api/pastes', jsonInit({ type: 'text', content: 'a' }, ALICE_U1)));
    expect(daysLeft(j)).toBe(90);
    const raw = await json<PasteResp>(await call('POST', '/api/pastes', { body: 'b', headers: { 'Content-Type': 'text/plain' }, identity: ALICE_U1 }));
    expect(daysLeft(raw)).toBe(90);
    const { body, contentType } = multipartBody([{ name: 'content', value: 'c' }]);
    const mp = await json<PasteResp>(await call('POST', '/api/pastes', { body, headers: { 'Content-Type': contentType }, identity: ALICE_U1 }));
    expect(daysLeft(mp)).toBe(90);
    const perm = await json<PasteResp>(await call('POST', '/api/pastes', jsonInit({ type: 'text', content: 'p', expires_in: 'permanent' }, ALICE_U1)));
    expect(perm.expires_at).toBeUndefined();
    const web = await json<PasteResp>(await call('POST', '/api/pastes', jsonInit({ type: 'text', content: 'w', expires_in: '30d' }, ALICE_U1)));
    expect(daysLeft(web)).toBe(30);
    // An edit that names no expiry leaves it alone.
    const ed = await json<PasteResp>(await call('PATCH', `/api/pastes/${perm.id}`, jsonInit({ content: 'p2' }, ALICE_U1)));
    expect(ed.expires_at).toBeUndefined();
  });

  it('MCP uploads without expires_in expire in 90 days; permanent stays permanent', async () => {
    const s = new McpServer({ store: newStore(), publicUrl: 'http://test.local', maxBody: 1 << 20, issuer: 'https://gitlab.example.com' });
    const who = { userId: 'u1', username: 'alice', email: '', name: '', avatarUrl: '', isAdmin: false, source: 'token' as const, tokenScopes: ['read', 'write'] as ('read' | 'write')[] };
    const up = async (args: Record<string, unknown>) => {
      const res = await s.handle(new Request('http://test.local/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'upload_text', arguments: args } }) }), who);
      return (JSON.parse(await res.text()) as { result: { structuredContent: { created_at: string; expires_at?: string } } }).result.structuredContent;
    };
    const d = await up({ content: 'x' });
    expect(Math.round((Date.parse(d.expires_at!) - Date.parse(d.created_at)) / DAY)).toBe(90);
    expect((await up({ content: 'y', expires_in: 'permanent' })).expires_at).toBeUndefined();
  });
});
