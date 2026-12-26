// Go: web.Handler.updateProfile — POST /account/profile (display name only).
// A default action so a plain form POST to this URL works and errors
// render the HTML error page; GET is a 405 at the gate (Go route is POST-only).
import { error, redirect } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import { NotFoundError } from '#lib/server/storage/index.ts';
import { formValue, readForm, webServerError } from '#lib/server/web.ts';
import type { Actions } from './$types';

export const actions: Actions = {
  default: async ({ locals, request }) => {
    const identity = locals.identity;
    if (identity.userId === '') error(401, 'Sign in to edit your profile.');
    const form = await readForm(request);
    const name = formValue(form, 'name').trim();
    // Go measures len(name) in bytes.
    if (Buffer.byteLength(name, 'utf8') > 120) error(400, 'Display name too long (max 120 chars).');
    try {
      app().store.updateUserName(identity.userId, name);
    } catch (e) {
      if (!(e instanceof NotFoundError)) webServerError(locals, e);
    }
    redirect(302, '/account');
  },
};
