// Open-mode informational page (paste#77): 404 when OAuth is enabled so
// production never serves a misleading "without authentication" banner.
import { error } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ setHeaders }) => {
  if (app().oauth !== null) error(404, 'Page not found.');
  setHeaders?.({ 'X-Robots-Tag': 'noindex, nofollow' });
  return {};
};
