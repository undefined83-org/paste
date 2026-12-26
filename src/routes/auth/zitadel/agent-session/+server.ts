// POST /auth/zitadel/agent-session: a listed agent's short browser session; 404 when none is listed.
import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { app } from '#lib/server/app.ts';

export const POST: RequestHandler = (event) => {
  const agents = app().zitadelAgents;
  if (!agents) error(404);
  return agents.exchange(event);
};
