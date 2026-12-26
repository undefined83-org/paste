// GET /auth/start — kicks off the GitLab OAuth dance. Only mounted when
// OAuth is configured; the gate in hooks 404s it otherwise (Go: route
// absent), this guard is belt-and-braces.
import { error, redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { app } from '#lib/server/app.ts';

export const GET: RequestHandler = (event) => {
  const oauth = app().oauth;
  if (!oauth) error(404);
  // Old links keep working when GitLab sign-in is off.
  if (!app().config.gitlabSignIn) redirect(302, '/auth/zitadel/start' + event.url.search);
  return oauth.login(event);
};
