// Go: web.Handler.loginSplash — the splash RequireAuth bounces to; the CTA
// carries ?redirect= through to /auth/start.
import { app } from '#lib/server/app.ts';
import { queryEscape } from '#lib/server/auth/http.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ url }) => {
  const redirect = url.searchParams.get('redirect') ?? '';
  const query = redirect !== '' ? '?redirect=' + queryEscape(redirect) : '';
  const startURL = app().config.gitlabSignIn && app().oauth ? '/auth/start' + query : null;
  const zitadelURL = app().zitadel ? '/auth/zitadel/start' + query : null;
  const oidcURL = app().oidc ? '/auth/oidc/start' + query : null;
  const canonicalUrl = app().config.publicUrl.replace(/\/+$/, '') + '/auth/login';
  return { redirect, startURL, zitadelURL, oidcURL, canonicalUrl };
};
