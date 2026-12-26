// Scope checks supplement gate.ts, including browser routes when called with a bearer.
import type { RequestEvent } from '@sveltejs/kit';
import { hasScope } from './auth/identity';
import { httpError } from './auth/http';
import { httpNotFound, writeError } from './api/http';
import { canAccess, ExpiredError, NotFoundError, type Store } from './storage';
import { routeScope, type RouteMatch } from './gate';

export function tokenRouteGate(event: RequestEvent, store: Store, match: Extract<RouteMatch, { kind: 'route' }>, path: string): Response | null {
  const id = event.locals.identity;
  const scope = routeScope(event.request.method, match);
  if (id.source !== 'token' || scope === null || hasScope(id, scope)) return null;
  const write = scope === 'write';
  // Resolve visibility before reporting a missing scope. Match the route's missing-object response.
  const pid =
    /^\/api\/pastes\/([^/]+)/.exec(path)?.[1] ??
    (match.pattern.startsWith('/{id:') || match.pattern.startsWith('/{id}/') ? path.split('/')[1] : undefined);
  if (pid) {
    try {
      const p = store.getPaste(pid);
      if (!canAccess(p, id.userId) || (!write && !hasScope(id, 'read') && p.visibility === 'private')) throw new NotFoundError();
    } catch (e) {
      if (!(e instanceof NotFoundError) && !(e instanceof ExpiredError)) throw e;
      if (e instanceof ExpiredError && canAccess(e.paste, id.userId) && write) {
        // Owners may still delete expired pastes, but need write scope.
      } else if (match.gate === 'api' || path.startsWith('/api/')) {
        return writeError(404, event.request.method === 'GET' && match.pattern === '/api/pastes/{id}/files' ? 'not found' : 'paste not found');
      } else {
        if (match.pattern.startsWith('/{id}/')) return httpNotFound();
        // Let SvelteKit render the same missing-page HTML as the route.
        return null;
      }
    }
  }
  const msg = 'forbidden: ' + (write ? 'write' : 'read') + ' scope required';
  return path.startsWith('/api/') ? writeError(403, msg) : httpError(msg, 403);
}
