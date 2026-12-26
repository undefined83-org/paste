// Public crawler rules (paste#77). Unlisted and private pastes also emit
// X-Robots-Tag: noindex, nofollow and <meta name="robots" content="noindex, nofollow">.
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

const BODY = [
  'User-agent: *',
  'Allow: /',
  'Allow: /auth/login',
  'Allow: /llms.txt',
  'Disallow: /api/',
  'Disallow: /auth/',
  'Disallow: /account',
  'Disallow: /agents',
  'Disallow: /mine',
  'Disallow: /moderate',
  'Disallow: /convert',
  'Disallow: /search',
  'Disallow: /mcp',
  'Disallow: /openmode',
  '',
].join('\n');

const HEADERS = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'public, max-age=3600',
  'X-Content-Type-Options': 'nosniff',
};

export const GET: RequestHandler = () => new Response(BODY, { status: 200, headers: HEADERS });
export const HEAD: RequestHandler = () => new Response(null, { status: 200, headers: HEADERS });
export const fallback = methodNotAllowed('GET', 'HEAD');
