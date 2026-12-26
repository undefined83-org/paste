// Built-server security contract. No browser or storage emulation.
import { describe, expect, it } from 'vitest';
import { ADMIN_TOKEN, BASE_URL, call } from './harness';

describe.skipIf(!BASE_URL)('paste43 built HTTP rules', () => {
  it('rule-native-live-flow: gates, raw isolation, native admin form, disabled forms and flag retention', async () => {
    const content = '<!doctype html><html><body><button onclick="this.textContent++">0</button></body></html>';
    const ids: string[] = [];
    const setSite = async (enabled: boolean) => {
      const response = await call('/moderate/live-pages', { token: ADMIN_TOKEN, body: new URLSearchParams(enabled ? { enabled: 'true' } : {}), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe('/moderate');
    };
    try {
      const created = await call('/api/pastes', { token: ADMIN_TOKEN, json: { content, live: true } });
      expect(created.status).toBe(201);
      expect(created.json).toMatchObject({ live: true, live_status: 'ready' });
      const id = created.json.id; ids.push(id);
      const page = await call(`/${id}/page`);
      expect(page.status).toBe(200);
      expect(page.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
      expect(page.headers.get('content-security-policy')).toContain("connect-src 'none'");
      expect(page.headers.get('referrer-policy')).toBe('no-referrer');
      expect(page.headers.get('x-content-type-options')).toBe('nosniff');
      expect(page.headers.has('set-cookie')).toBe(false);
      expect(page.text).toContain(content);
      const raw = await call(`/${id}/raw`);
      expect(raw.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(raw.headers.get('content-security-policy')).toBe('sandbox');
      expect(raw.text).toBe(content);
      const view = await call(`/${id}`);
      expect(view.text).toContain('sandbox="allow-scripts"');
      expect(view.text).toContain('aria-pressed="false"');

      const privatePaste = await call('/api/pastes', { token: ADMIN_TOKEN, json: { content, live: true, visibility: 'private' } });
      ids.push(privatePaste.json.id);
      const hidden = await call(`/${privatePaste.json.id}/page`);
      const missing = await call('/missing43/page');
      expect(hidden.status).toBe(missing.status);
      expect(hidden.text).toBe(missing.text);
      const protectedPaste = await call('/api/pastes', { token: ADMIN_TOKEN, json: { content, live: true, password: 'synthetic-only' } });
      ids.push(protectedPaste.json.id);
      expect((await call(`/${protectedPaste.json.id}/page`)).status).toBe(401);
      const unlocked = await call(`/${protectedPaste.json.id}/unlock`, { body: new URLSearchParams({ password: 'synthetic-only' }), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html', Origin: BASE_URL } });
      expect(unlocked.status).toBe(303);
      const cookie = unlocked.headers.get('set-cookie')!.split(';')[0];
      expect((await call(`/${protectedPaste.json.id}/page`, { headers: { Cookie: cookie } })).status).toBe(200);

      await setSite(false);
      expect((await call(`/${id}/page`)).status).toBe(404);
      const disabled = await call(`/${id}`, { token: ADMIN_TOKEN });
      expect(disabled.text).not.toContain('class="lp-spine"');
      expect(disabled.text).not.toContain('class="lp-wake"');
      expect(disabled.text).not.toContain('<iframe');
      expect((await call(`/${id}/edit`, { token: ADMIN_TOKEN })).text).toContain('Off site-wide');
      expect((await call('/', { token: ADMIN_TOKEN })).text).toContain('Off site-wide');
      expect((await call(`/api/pastes/${id}`, { token: ADMIN_TOKEN })).json).toMatchObject({ live: true, live_status: 'site_disabled' });
      await setSite(true);
      expect((await call(`/${id}/page`)).status).toBe(200);
    } finally {
      await setSite(true);
      for (const id of ids) await call(`/api/pastes/${id}`, { method: 'DELETE', token: ADMIN_TOKEN });
    }
  });
});
