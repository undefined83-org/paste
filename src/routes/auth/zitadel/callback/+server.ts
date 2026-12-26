// GET /auth/zitadel/callback: sign-in through Zitadel; 404 when it is not configured.
import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { app } from '#lib/server/app.ts';

export const GET: RequestHandler = (event) => {
  const zitadel = app().zitadel;
  if (!zitadel) error(404);
  return zitadel.callback(event);
};
