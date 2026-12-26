// POST /auth/logout — clears the session, redirects to /auth/signed-out.
import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { app } from '#lib/server/app.ts';

export const POST: RequestHandler = (event) => {
  const oauth = app().oauth;
  if (!oauth) error(404);
  return oauth.logout(event);
};
