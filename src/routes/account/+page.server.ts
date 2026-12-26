// Go: web.Handler.account — profile, usage, API keys, connected apps.
import { error, isHttpError } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import type { UserStats } from '#lib/server/storage/index.ts';
import type { Actions, PageServerLoad } from './$types';
import { humanBytes } from '#lib/format.ts';
import { newToken } from '#lib/server/id.ts';
import { createAPIToken } from '#lib/server/auth/token.ts';
import { parseTokenFormPolicy, assertTokenExpiryWithinParent, TokenPolicyError } from '#lib/server/auth/token-policy.ts';
import { formValue, readForm, webServerError } from '#lib/server/web.ts';

export const load: PageServerLoad = ({ locals }) => {
  const { store } = app();
  const userId = locals.identity.userId;
  let toks;
  try {
    toks = store.listTokens(userId);
  } catch (e) {
    webServerError(locals, e);
  }
  let stats: UserStats;
  try {
    stats = store.userStats(userId);
  } catch {
    // Stats are nice-to-have; failing soft beats failing the whole page.
    stats = { pasteCount: 0, bytesUsed: 0, tokenCount: 0 };
  }
  const tokens = toks.map((t) => ({ name: t.name, hash: t.hash, createdAt: t.createdAt, lastUsed: t.lastUsed, expiresAt: t.expiresAt, scopes: t.scopes }));
  // Tokens used at least once, most recent first (stable).
  const connectedApps = tokens
    .filter((t) => t.lastUsed !== null)
    .map((t, i) => ({ t, i }))
    .sort((a, b) => b.t.lastUsed!.getTime() - a.t.lastUsed!.getTime() || a.i - b.i)
    .map(({ t }) => t);
  // Go: NavActive "account" → body[data-settings-rail="persistent"] (pipeline reads this).
  locals.settingsRailPersistent = true;
  return {
    tokens,
    connectedApps,
    tokenExpiryDays: app().config.tokenExpiryDays,
    stats,
    bytesUsedHuman: humanBytes(stats.bytesUsed),
  };
};

export const actions: Actions = {
  createToken: async ({ locals, request, setHeaders }) => {
    const form = await readForm(request);
    const name = formValue(form, 'name').trim();
    let raw: string;
    try {
      raw = newToken();
      const policy = parseTokenFormPolicy(formValue(form, 'expires_in'), formValue(form, 'scopes') || undefined, app().config.tokenExpiryDays);
      if (locals.identity.source === 'token' && policy.scopes.some(s => !locals.identity.tokenScopes?.includes(s))) {
        error(403, 'forbidden: token scopes cannot be expanded');
      }
      assertTokenExpiryWithinParent(policy, locals.identity);
      createAPIToken(app().store, locals.identity.userId, name, raw, policy);
    } catch (e) {
      if (isHttpError(e)) throw e;
      if (e instanceof TokenPolicyError) error(400, e.message);
      webServerError(locals, e);
    }
    setHeaders({ 'cache-control': 'no-store' });
    return { token: raw };
  },
};
