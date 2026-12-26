// POST /{id}/unlock — the password card's form (paste#13). Public gate:
// a visitor needs no account to unlock a paste shared with them.
//
// The right password sets the per-paste unlock cookie (HttpOnly,
// SameSite=Lax, Secure on https, Path=/{id}, 7 days, MACed with the session
// secret over the paste id and its current password hash) and redirects to
// /{id}. A wrong one re-renders the card with an error (401); too many wrong
// ones answer 429 + Retry-After without checking the password. The password
// itself is never logged, echoed, or put in the redirect.
//
// GET /{id}/unlock just redirects to the paste.
import { error, redirect } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import { canAccess } from '#lib/server/storage/index.ts';
import {
  bypassesPassword,
  clientKey,
  isProtected,
  issueUnlock,
  normalizePassword,
  tryPassword,
  unlockCookieName,
  unlockCookieOptions,
} from '#lib/server/password.ts';
import { formValue, notFound, passwordCard, readForm } from '#lib/server/web.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ params }) => {
  redirect(303, '/' + params.id);
};

export const actions: Actions = {
  default: async ({ locals, params, request, cookies, getClientAddress }) => {
    const { store, sessions } = app();
    let p;
    try {
      p = store.getPaste(params.id);
    } catch (e) {
      notFound(e, locals);
    }
    const identity = locals.identity;
    // Same answer as GET /{id} for a paste the caller may not see.
    if (!canAccess(p, identity.userId)) error(404, 'Paste not found, deleted, or expired.');
    if (!isProtected(p) || bypassesPassword(p, identity)) redirect(303, '/' + p.id);

    const form = await readForm(request);
    const offered = formValue(form, 'password');
    if (normalizePassword(offered) === '') passwordCard(locals, p.id);

    const r = await tryPassword(p, offered, clientKey(identity, getClientAddress));
    if (r.ok) {
      cookies.set(unlockCookieName(p.id), issueUnlock(sessions.secret, p), unlockCookieOptions(p.id, sessions.secure));
      redirect(303, '/' + p.id);
    }
    if (r.status === 429) passwordCard(locals, p.id, { retryAfter: r.retryAfter });
    passwordCard(locals, p.id, { wrong: true });
  },
};
