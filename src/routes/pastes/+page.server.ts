// Go: web.Handler.public — visibility=public pastes, 100 newest.
import { app } from '#lib/server/app.ts';
import { listEntry, webServerError } from '#lib/server/web.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
  let pastes;
  try {
    pastes = app().store.listPastes({ visibility: 'public', limit: 100 });
  } catch (e) {
    webServerError(locals, e);
  }
  return { heading: 'Public pastes', pastes: pastes.map((p) => listEntry(p, true)) };
};
