// Go: web.Handler.moderate — admin-only; 404 (not 403) for everyone else
// so the surface's existence doesn't leak.
import { error } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import type { Paste, User } from '#lib/server/storage/index.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
  if (!locals.identity.isAdmin) error(404, 'Page not found.');
  const { store } = app();
  let publics: Paste[] = [];
  let users: User[] = [];
  try {
    publics = store.listPastes({ visibility: 'public', limit: 100 });
  } catch {
    /* Go ignores the error */
  }
  try {
    users = store.listUsers();
  } catch {
    /* Go ignores the error */
  }
  return {
    livePagesEnabled: store.livePagesEnabled(),
    publicPastes: publics.map((p) => ({ id: p.id, filename: p.filename, ownerName: p.ownerName, size: p.size, createdAt: p.createdAt })),
    operators: users.map((u) => ({ username: u.username, email: u.email, isAdmin: u.isAdmin })),
    pastesCount: publics.length,
    usersCount: users.length,
    reportsCount: 0,
  };
};
