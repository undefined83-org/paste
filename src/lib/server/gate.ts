import type { TokenScope } from './auth/token-policy';
// The chi route table of cmd/server/main.go buildRouter, reduced to what
// the central gate in hooks.server.ts needs: which (method, path) exists
// and which middleware group it was mounted in. Which group a route is in
// IS the security boundary, so it lives in one place instead of in each
// +server.ts / +page.server.ts.
//
// Gates:
//   public  - no auth middleware (handlers may still enforce CanAccess)
//   api     - RequireAuthAPI, only when OAuth is configured (401 + challenge)
//   web     - RequireAuth, only when OAuth is configured (browser GET -> 302
//             /auth/login?redirect=..., else 401 + challenge)
//   admin   - RequireAuthAPI + RequireAdmin, ALWAYS (even in open mode)
//   oauth   - public, but only mounted when OAuth is configured (404 otherwise)
//
// Path -> gate table (ID = [A-Za-z0-9][A-Za-z0-9-]{2,39}, other {params} = one segment):
//
//   public  *      /static/*                          (assets; served by adapter before hooks)
//   public  GET    /healthz, /healthz/auth, /readyz
//   public  GET    /.well-known/oauth-protected-resource
//   oauth   GET    /auth/start, /auth/callback
//   oauth   GET    /auth/zitadel/start, /auth/zitadel/callback   (404 without ZITADEL_* settings)
//   oauth   GET    /auth/oidc/start, /auth/oidc/callback         (404 without OIDC_* settings)
//   oauth   POST   /auth/zitadel/agent-session   (checks its own bearer token; 404 without ZITADEL_AGENTS)
//   oauth   POST   /auth/logout
//   api     POST   /api/pastes, /api/uploads, /api/preview
//   api     GET    /api/pastes, /api/search
//   api     GET PATCH DELETE /api/pastes/{id}
//   api     GET POST /api/pastes/{id}/files
//   api     DELETE /api/pastes/{id}/files/{name}
//   api     GET POST /api/pastes/{id}/convert   (H.264 copies, paste#9)
//   api     GET DELETE /api/convert/jobs/{job_id}   (conversion jobs, paste#37; owner-only)
//   api     GET    /api/convert/queue           (the shared queue, private pastes masked)
//   api     HEAD GET /api/slug/{slug}
//   api     GET POST /api/tokens
//   api     DELETE /api/tokens/{hash}
//   api     PATCH  /api/me
//   api     GET POST /mcp
//   admin   GET POST /api/admin/users
//   admin   GET POST /api/admin/users/{user_id}/tokens
//   admin   DELETE /api/admin/users/{user_id}/tokens/{hash}
//   admin   POST   /api/admin/users/{user_id}/deactivate, .../reactivate
//   provision POST /api/provision/agents   (token with the provision scope)
//   public  GET HEAD /{id}/raw, /{id}/dl, /{id}/files/{name}, /{id}/files/{name}/raw, /{id}/files/{name}/dl
//   public  GET    /api/me, /api/pastes/{id}/rendered, /api/convert/formats
//   public  GET    /auth/login, /auth/signed-out, /openmode, /codecs
//   public  GET    /{ID}
//   public  GET POST /{ID}/unlock   (password card form, paste#13; GET redirects to /{ID})
//   web     GET    /, /mine, /pastes, /account, /agents, /moderate
//   web     GET    /agents/{name:[A-Za-z0-9._-]+}
//   web     GET    /convert, /convert/{slug}   (conversion pages, paste#42)
//   web     GET POST /{ID}/edit
//   web     POST   /{ID}/delete, /account, /account/profile, /account/tokens, /account/tokens/{hash}/delete
//
// Matching follows chi: among routes whose pattern matches the path AND
// that register the method, the most specific wins, comparing segment by
// segment static < regexp param < plain param < catch-all. A path that
// matches some route but not the method is a 405 (chi answers it before
// any group middleware runs, so no auth). A path matching nothing is a 404.

export type Gate = 'public' | 'api' | 'web' | 'admin' | 'provision' | 'oauth';

type SegKind = 0 | 1 | 2 | 3; // static, regexp, param, catch-all
interface Seg {
  kind: SegKind;
  text?: string;
  re?: RegExp;
}
interface Route {
  methods: string[];
  pattern: string;
  segs: Seg[];
  gate: Gate;
}

const ID = '[A-Za-z0-9][A-Za-z0-9-]{2,39}';
const ALL = ['CONNECT', 'DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'TRACE'];
/** chi's methodMap: anything else is a 405 on every path. */
export const STANDARD_METHODS = new Set(ALL);

function compile(pattern: string): Seg[] {
  if (pattern === '/') return [];
  return pattern.slice(1).split('/').map((s): Seg => {
    if (s === '*') return { kind: 3 };
    const m = /^\{[a-z_]+(?::(.+))?\}$/.exec(s);
    if (!m) return { kind: 0, text: s };
    if (m[1]) return { kind: 1, re: new RegExp('^' + m[1] + '$') };
    return { kind: 2 };
  });
}

const TABLE: [string[], string, Gate][] = [
  [ALL, '/static/*', 'public'],
  [['GET'], '/healthz', 'public'],
  [['GET'], '/healthz/auth', 'public'],
  [['GET'], '/readyz', 'public'],
  [['GET', 'HEAD'], '/robots.txt', 'public'],
  [['GET', 'HEAD'], '/llms.txt', 'public'],
  [['GET'], '/auth/start', 'oauth'],
  [['GET'], '/auth/callback', 'oauth'],
  [['GET'], '/auth/zitadel/start', 'oauth'],
  [['GET'], '/auth/zitadel/callback', 'oauth'],
  [['GET'], '/auth/oidc/start', 'oauth'],
  [['GET'], '/auth/oidc/callback', 'oauth'],
  [['POST'], '/auth/zitadel/agent-session', 'oauth'],
  [['POST'], '/auth/logout', 'oauth'],
  [['GET'], '/.well-known/oauth-protected-resource', 'public'],
  // apiH.Mount + mcpS.Mount (RequireAuthAPI when OAuth is on)
  [['POST', 'GET'], '/api/pastes', 'api'],
  [['POST'], '/api/uploads', 'api'],
  [['GET', 'PATCH', 'DELETE'], '/api/pastes/{id}', 'api'],
  [['GET', 'POST'], '/api/pastes/{id}/files', 'api'],
  [['DELETE'], '/api/pastes/{id}/files/{name}', 'api'],
  [['GET', 'POST'], '/api/pastes/{id}/convert', 'api'],
  // The conversion engine (paste#37): a job is its owner's; the queue is for signed-in users.
  [['GET', 'DELETE'], '/api/convert/jobs/{job_id}', 'api'],
  [['GET'], '/api/convert/queue', 'api'],
  [['GET'], '/api/search', 'api'],
  [['HEAD', 'GET'], '/api/slug/{slug}', 'api'],
  [['POST'], '/api/preview', 'api'],
  [['GET', 'POST'], '/api/tokens', 'api'],
  [['DELETE'], '/api/tokens/{hash}', 'api'],
  [['PATCH'], '/api/me', 'api'],
  [['POST', 'GET'], '/mcp', 'api'],
  // adminH.Mount (RequireAuthAPI + RequireAdmin, always)
  [['GET', 'POST'], '/api/admin/users', 'admin'],
  [['GET', 'POST'], '/api/admin/users/{user_id}/tokens', 'admin'],
  [['DELETE'], '/api/admin/users/{user_id}/tokens/{hash}', 'admin'],
  [['POST'], '/api/admin/users/{user_id}/deactivate', 'admin'],
  [['POST'], '/api/admin/users/{user_id}/reactivate', 'admin'],
  // A bearer token whose only scope is `provision`, ALWAYS (even in open mode).
  [['POST'], '/api/provision/agents', 'provision'],
  // apiH.MountPublic
  [['GET', 'HEAD'], '/{id}/raw', 'public'],
  [['GET', 'HEAD'], '/{id}/page', 'public'],
  [['GET', 'HEAD'], '/{id}/dl', 'public'],
  [['GET', 'HEAD'], '/{id}/files/{name}', 'public'],
  [['GET', 'HEAD'], '/{id}/files/{name}/raw', 'public'],
  [['GET', 'HEAD'], '/{id}/files/{name}/dl', 'public'],
  [['GET'], '/api/me', 'public'],
  [['GET'], '/api/pastes/{id}/rendered', 'public'],
  // What this server's ffmpeg converts (paste#37): no data, so no account needed.
  [['GET'], '/api/convert/formats', 'public'],
  // webH.MountPublic / MountViewable
  [['GET', 'HEAD'], '/auth/login', 'public'],
  [['GET'], '/auth/signed-out', 'public'],
  [['GET', 'HEAD'], '/openmode', 'public'],
  // What this browser can play (paste#9); asks the browser, reads nothing.
  [['GET'], '/codecs', 'public'],
  [['GET', 'HEAD', 'POST'], `/{id:${ID}}`, 'public'],
  // Password card form (paste#13). Public: unlocking a shared paste needs no
  // account. The action checks visibility and the password itself.
  [['GET', 'POST'], `/{id:${ID}}/unlock`, 'public'],
  // webH.Mount (RequireAuth when OAuth is on)
  [['GET'], '/', 'web'],
  [['GET'], '/mine', 'web'],
  [['GET'], '/pastes', 'web'],
  [['GET', 'POST'], `/{id:${ID}}/edit`, 'web'],
  [['POST'], `/{id:${ID}}/delete`, 'web'],
  [['GET', 'POST'], '/account', 'web'],
  [['POST'], '/account/profile', 'web'],
  [['POST'], '/account/tokens', 'web'],
  [['POST'], '/account/tokens/{hash}/delete', 'web'],
  [['GET'], '/agents', 'web'],
  [['GET'], '/agents/{name:[A-Za-z0-9._-]+}', 'web'],
  [['GET'], '/moderate', 'web'],
  [['POST'], '/moderate/live-pages', 'admin'],
  // Conversion pages (paste#42): the hub, a category or a pair page.
  [['GET'], '/convert', 'web'],
  [['GET'], '/convert/{slug}', 'web'],
];

export const ROUTES: Route[] = TABLE.map(([methods, pattern, gate]) => ({ methods, pattern, gate, segs: compile(pattern) }));

/** Priority vector if the route's pattern matches the path, else null. */
function matchPath(r: Route, parts: string[]): SegKind[] | null {
  const prio: SegKind[] = [];
  for (let i = 0; i < r.segs.length; i++) {
    const s = r.segs[i];
    if (s.kind === 3) {
      // catch-all: matches the rest (possibly empty)
      if (i >= parts.length) return null; // "/static" alone does not match "/static/*"
      prio.push(3);
      return prio;
    }
    const p = parts[i];
    if (p === undefined) return null;
    if (s.kind === 0 && p !== s.text) return null;
    if (s.kind === 1 && !s.re!.test(p)) return null;
    if (s.kind === 2 && p === '') return null;
    prio.push(s.kind);
  }
  return r.segs.length === parts.length ? prio : null;
}

function lessPrio(a: SegKind[], b: SegKind[]): boolean {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return a.length < b.length;
}

export type RouteMatch =
  | { kind: 'route'; gate: Gate; pattern: string }
  | { kind: 'method-not-allowed'; allow: string[] }
  | { kind: 'not-found' };

/**
 * Resolve (method, path) the way chi did. `oauthEnabled` drops the /auth
 * routes that main.go only mounted when OAuth was configured.
 */
export function matchRoute(method: string, path: string, oauthEnabled: boolean): RouteMatch {
  const parts = path === '/' ? [] : path.slice(1).split('/');
  let best: { r: Route; prio: SegKind[] } | null = null;
  const others: { r: Route; prio: SegKind[] }[] = [];
  for (const r of ROUTES) {
    if (r.gate === 'oauth' && !oauthEnabled) continue;
    const prio = matchPath(r, parts);
    if (!prio) continue;
    if (r.methods.includes(method)) {
      if (!best || lessPrio(prio, best.prio)) best = { r, prio };
    } else others.push({ r, prio });
  }
  // chi appends the methods of EVERY tree node that matched the path, in
  // DFS (specificity) order, without de-duplicating: DELETE /mcp answers
  // Allow: POST, GET (the /mcp node; Go map order, random) then GET again
  // (the /{id} view route, since "mcp" matches the ID regex).
  others.sort((x, y) => (lessPrio(x.prio, y.prio) ? -1 : lessPrio(y.prio, x.prio) ? 1 : 0));
  // Never let a less specific pattern (e.g. /{id}) match a method when a more specific
  // route (e.g. static /mine) owns this path under other methods.
  if (best && others.length > 0 && lessPrio(others[0].prio, best.prio)) {
    best = null;
  }
  const allow = others.flatMap((o) => o.r.methods);
  if (best) return { kind: 'route', gate: best.r.gate, pattern: best.r.pattern };
  if (allow.length) return { kind: 'method-not-allowed', allow };
  return { kind: 'not-found' };
}

/** Scope required in addition to the route's existing auth gate. MCP checks each tool. */
export function routeScope(method: string, match: Extract<RouteMatch, { kind: 'route' }>): TokenScope | null {
  const p = match.pattern;
  if (p === '/mcp' || match.gate === 'oauth') return null;
  if (match.gate === 'public' && !p.startsWith('/{id') && p !== '/api/me' && p !== '/api/pastes/{id}/rendered') return null;
  // Preview, unlocking, and burn reveal read content, without changing grants.
  return (
    ['GET', 'HEAD', 'OPTIONS'].includes(method) ||
    p === '/api/preview' ||
    p.endsWith('/unlock') ||
    p === `/{id:${ID}}`
  )
    ? 'read'
    : 'write';
}
