// Go: web.Handler.deleteToken — POST /account/tokens/{hash}/delete.
import { redirect } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import { NotFoundError } from '#lib/server/storage/index.ts';
import { webServerError } from '#lib/server/web.ts';
import type { Actions } from './$types';

export const actions: Actions = {
  default: async ({ locals, params }) => {
    try {
      app().store.deleteToken(params.hash, locals.identity.userId);
    } catch (e) {
      if (!(e instanceof NotFoundError)) webServerError(locals, e);
    }
    redirect(302, '/account');
  },
};
