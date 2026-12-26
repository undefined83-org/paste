// Go: web.Handler.agents — each API token shown as an agent (1:1).
import { app } from '#lib/server/app.ts';
import { agentSummaries } from '#lib/server/agents.ts';
import { webServerError } from '#lib/server/web.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
  const { store } = app();
  let toks;
  try {
    toks = store.listTokens(locals.identity.userId);
  } catch (e) {
    webServerError(locals, e);
  }
  let pasteCount = 0;
  try {
    pasteCount = store.userStats(locals.identity.userId).pasteCount;
  } catch {
    /* Go ignores the error (zero value) */
  }
  // Go: NavActive "account" → body[data-settings-rail="persistent"] (pipeline reads this).
  locals.settingsRailPersistent = true;
  return { agents: agentSummaries(toks), pasteCount };
};
