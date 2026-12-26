// Port of internal/api/view_test.go. Go's routerOn mounted fresh routers over
// one shared store with different identities; here one app/store is shared
// and each call carries its own identity.
import { describe, expect, it } from 'vitest';
import { ALICE_U1, call, ident, json, newTestApp } from '../../../../test/helpers';
import { anonymous } from '#lib/server/auth/identity.ts';
import type { PasteResp } from './api';
import type { MeResp } from './view';

describe('view', () => {
  it('TestMeAnonymousAndAuthed', async () => {
    newTestApp();
    let rec = await call('GET', '/api/me', { identity: anonymous() });
    expect(rec.status, 'anon /api/me').toBe(200);
    let m = await json<MeResp>(rec);
    expect(!m.authenticated && (m.username ?? '') === '', `anon must be authenticated:false, got ${JSON.stringify(m)}`).toBe(true);

    rec = await call('GET', '/api/me', { identity: ALICE_U1 });
    m = await json<MeResp>(rec);
    expect(m.authenticated && m.username === 'alice', `authed /api/me = ${JSON.stringify(m)}`).toBe(true);
  });

  it('TestRenderedEndpoint', async () => {
    newTestApp();
    const owner = ALICE_U1;
    const create = async (body: string): Promise<PasteResp> => {
      const rec = await call('POST', '/api/pastes', { body, headers: { 'Content-Type': 'application/json' }, identity: owner });
      expect(rec.status, 'create').toBe(201);
      return json<PasteResp>(rec);
    };

    const md = await create('{"type":"text","content":"# Hello\\n\\n**bold**","language":"md","visibility":"private"}');
    let rec = await call('GET', `/api/pastes/${md.id}/rendered`, { identity: owner });
    expect(rec.status, 'rendered').toBe(200);
    const out = await json<{ html: string }>(rec);
    expect(out.html.includes('<h1') && out.html.includes('<strong>'), `rendered html = ${out.html}`).toBe(true);

    // Private paste 404s for a non-owner AND for anonymous.
    for (const [name, who] of [['other', ident('u2', 'bob')], ['anon', anonymous()]] as const) {
      rec = await call('GET', `/api/pastes/${md.id}/rendered`, { identity: who });
      expect(rec.status, `${name} rendered on private`).toBe(404);
    }

    // Unlisted markdown renders for anonymous (share-the-link workflow).
    const unl = await create('{"type":"text","content":"# Shared","language":"md","visibility":"unlisted"}');
    rec = await call('GET', `/api/pastes/${unl.id}/rendered`, { identity: anonymous() });
    expect(rec.status, 'anon rendered on unlisted').toBe(200);

    // Non-markdown text paste → 400 (SPA falls back to /raw).
    const txt = await create('{"type":"text","content":"plain","language":"go","visibility":"unlisted"}');
    rec = await call('GET', `/api/pastes/${txt.id}/rendered`, { identity: owner });
    expect(rec.status, 'rendered on non-md').toBe(400);
  });
});
