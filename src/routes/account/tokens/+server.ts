// Preserve old form submissions, with creation and reveal rendered at /account.
import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = () => redirect(307, '/account?/createToken');
