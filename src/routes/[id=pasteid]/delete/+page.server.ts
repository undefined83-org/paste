// Go: web.Handler.delete — POST /{id}/delete. Expired pastes can still be
// deleted by their owner; owner-less (anonymous) pastes by anyone signed in.
import { error, redirect } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import { ExpiredError, NotFoundError, canAccess, type Paste } from '#lib/server/storage/index.ts';
import { notFound, webServerError } from '#lib/server/web.ts';
import type { Actions } from './$types';

export const actions: Actions = {
  default: async ({ locals, params }) => {
    const { store } = app();
    let p: Paste;
    try {
      p = store.getPaste(params.id);
    } catch (e) {
      if (!(e instanceof ExpiredError)) notFound(e, locals);
      p = e.paste;
    }
    if (!canAccess(p, locals.identity.userId)) error(404, 'Paste not found, deleted, or expired.');
    if (p.ownerId !== '' && p.ownerId !== locals.identity.userId) error(403, 'not your paste');
    try {
      await store.deletePaste(params.id);
    } catch (e) {
      if (!(e instanceof NotFoundError)) webServerError(locals, e);
    }
    redirect(302, '/mine');
  },
};
