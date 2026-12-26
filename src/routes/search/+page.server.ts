// Global /search was removed in paste#40; return 404 directly.
import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = () => {
  error(404, 'Not found');
};
