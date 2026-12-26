import { app } from '#lib/server/app.ts';
import { error, redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
export const POST: RequestHandler = async ({ locals, request }) => {
  // Defense-in-depth behind gate.ts 'admin' gate.
  if (!locals.identity.isAdmin) error(403, 'forbidden: admin required');
  const form = await request.formData();
  app().store.setLivePagesEnabled(form.get('enabled') === 'true');
  redirect(303, '/moderate');
};
