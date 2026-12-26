// Go: web.Handler.agentDetail — /agents/{name:[A-Za-z0-9._-]+}.
import { error } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import { agentSummary } from '#lib/server/agents.ts';
import { agentSlug } from '#lib/format.ts';
import type { Paste } from '#lib/server/storage/index.ts';
import { webServerError } from '#lib/server/web.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, params }) => {
  // The chi pattern restricts the segment; anything else is no route (404).
  if (!/^[A-Za-z0-9._-]+$/.test(params.name)) error(404, 'Page not found.');
  const { store } = app();
  const userId = locals.identity.userId;
  let toks;
  try {
    toks = store.listTokens(userId);
  } catch (e) {
    webServerError(locals, e);
  }
  const found = toks.find((t) => agentSlug(t.name, t.hash) === params.name);
  if (!found) error(404, 'No agent by that name on your account.');
  let pastes: Paste[] = [];
  let pasteCount = 0;
  try {
    pastes = store.listPastes({ ownerId: userId, limit: 50 });
  } catch {
    /* Go ignores the error */
  }
  try {
    pasteCount = store.userStats(userId).pasteCount;
  } catch {
    /* Go ignores the error */
  }
  // Go: NavActive "account" → body[data-settings-rail="persistent"] (pipeline reads this).
  locals.settingsRailPersistent = true;
  return {
    // Go titles the page with the raw token name, not the display name.
    pageTitle: found.name + ' · agent',
    agent: agentSummary(found),
    pastes: pastes.map((p) => ({ id: p.id, filename: p.filename, visibility: p.visibility, size: p.size, createdAt: p.createdAt })),
    pasteCount,
  };
};
