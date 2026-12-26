// GET /auth/callback — completes the OAuth flow, sets paste_session.
import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { app } from '#lib/server/app.ts';

export const GET: RequestHandler = (event) => {
  const oauth = app().oauth;
  if (!oauth || !app().config.gitlabSignIn) error(404);
  return oauth.callback(event);
};
