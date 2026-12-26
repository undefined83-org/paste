// GET /auth/oidc/callback: generic OIDC callback; 404 when not configured.
import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { app } from '#lib/server/app.ts';

export const GET: RequestHandler = (event) => {
  const oidc = app().oidc;
  if (!oidc) error(404);
  return oidc.callback(event);
};
