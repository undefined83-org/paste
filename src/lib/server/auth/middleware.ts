// Identity resolution and auth gates (Go: internal/auth/middleware.go).
//
// Gates return a Response to short-circuit, or null to continue.
import type { Cookies, RequestEvent } from '@sveltejs/kit';
import { isActive, type Store } from '#lib/server/storage/index.ts';
import { app } from '#lib/server/app.ts';
import { anonymous, authenticated, type Identity } from './identity';
import type { SessionStore } from './session';
import { hashToken } from './token';
import { PROVISION_SCOPE } from './token-policy';
import { httpError, queryEscape, redirect } from './http';

export { queryEscape };

/** Go *http.MaxBytesError, raised by the body-size limit in hooks.server.ts. */
export class MaxBytesError extends Error {
  constructor(readonly limit: number) {
    super('http: request body too large');
    this.name = 'MaxBytesError';
  }
}

/** Go r.URL.RequestURI(): escaped path plus "?query" when present. */
export function requestURI(url: URL): string {
  return (url.pathname || '/') + url.search;
}

// presentedBearer: the header, not the resolved identity, decides — a
// token that failed to resolve is exactly the invalid_token case.
export function bearerValue(request: Request): string | null {
  const match = /^Bearer[ \t]+(.+)$/i.exec(request.headers.get('authorization') ?? '');
  return match?.[1].trim() || null;
}

export interface MiddlewareOptions {
  sessions: SessionStore;
  store: Store;
  /** RequireAuth redirects browsers to /auth/login only when OAuth is on. */
  oauthEnabled: boolean;
  /** RFC 9728 resource_metadata advertised on every 401; '' omits it. */
  resourceMetadataUrl: string;
}

type GateEvent = Pick<RequestEvent, 'request' | 'url' | 'locals'>;

export class Middleware {
  constructor(readonly opts: MiddlewareOptions) {}

  /**
   * WWW-Authenticate for a 401: realm, error="invalid_token" only when a
   * bearer credential was actually presented (RFC 6750 s3.1), and the
   * resource_metadata pointer (RFC 9728 s5.1).
   */
  challenge(request: Request): string {
    const parts = ['realm="paste"'];
    if (bearerValue(request) !== null) parts.push('error="invalid_token"');
    if (this.opts.resourceMetadataUrl !== '') {
      parts.push('resource_metadata="' + this.opts.resourceMetadataUrl + '"');
    }
    return 'Bearer ' + parts.join(', ');
  }

  unauthorized(request: Request): Response {
    return httpError('unauthorized', 401, { 'WWW-Authenticate': this.challenge(request) });
  }

  /**
   * Go identityFromRequest: bearer token first, then the session cookie.
   * is_admin always comes from the users row. Invalid or deactivated bearer
   * credentials never fall back to cookie authentication. A deactivated
   * user's session is anonymous. So is a session whose user row is missing
   * or unreadable: Go let it through as a non-admin, but a sign-in always writes its row, so a
   * session without one names an identity Paste no longer has (paste#23).
   */
  async identityFromRequest(request: Request, cookies?: Pick<Cookies, 'set'>): Promise<Identity> {
    const raw = bearerValue(request);
    if (raw !== null) {
      try {
        const tok = this.opts.store.lookupToken(hashToken(raw));
        const u = this.opts.store.getUser(tok.userId);
        if (isActive(u)) {
          return {
            userId: u.id, username: u.username, email: u.email, name: u.name,
            avatarUrl: u.avatarUrl, isAdmin: u.isAdmin, source: 'token', tokenScopes: tok.scopes, tokenExpiresAt: tok.expiresAt,
          };
        }
      } catch {
        // Invalid token or unavailable user: refuse this bearer credential.
      }
      // A presented bearer credential never falls back to cookie auth: bearer
      // requests are exempt from the browser origin check.
      return anonymous();
    }
    const p = await this.opts.sessions.fromRequest(request, cookies);
    if (p) {
      const id: Identity = {
        userId: p.userId, username: p.username, email: p.email ?? '', name: p.name ?? '',
        avatarUrl: p.avatarUrl ?? '', isAdmin: false, source: 'session',
      };
      let u;
      try {
        u = this.opts.store.getUser(p.userId);
      } catch {
        return anonymous();
      }
      if (!isActive(u)) return anonymous();
      id.isAdmin = u.isAdmin;
      return id;
    }
    return anonymous();
  }

  isBrowserGET(request: Request): boolean {
    if (request.method !== 'GET') return false;
    const accept = request.headers.get('accept') ?? '';
    return accept.includes('text/html') || accept === '' || accept === '*/*';
  }

  /** Browser GETs go to /auth/login?redirect=<RequestURI> (OAuth on); everything else 401. */
  requireAuth(event: GateEvent): Response | null {
    if (authenticated(event.locals.identity)) return null;
    if (this.isBrowserGET(event.request) && this.opts.oauthEnabled) {
      return redirect(event.request, '/auth/login?redirect=' + queryEscape(requestURI(event.url)), 302);
    }
    return this.unauthorized(event.request);
  }

  /** Always 401, never redirects. /api/* and /mcp. */
  requireAuthAPI(event: GateEvent): Response | null {
    if (authenticated(event.locals.identity)) return null;
    return this.unauthorized(event.request);
  }

  /** 401 for anonymous, 403 for authenticated non-admins. */
  requireAdmin(event: GateEvent): Response | null {
    const id = event.locals.identity;
    if (!authenticated(id)) return this.unauthorized(event.request);
    if (!id.isAdmin) return httpError('forbidden: admin required', 403);
    return null;
  }

  /**
   * Only a bearer token minted with the provision scope passes: not a session, not an
   * admin, not a read/write token. The scope is never combined with another.
   */
  requireProvision(event: GateEvent): Response | null {
    const id = event.locals.identity;
    if (!authenticated(id)) return this.unauthorized(event.request);
    if (id.source !== 'token' || !id.tokenScopes?.includes(PROVISION_SCOPE)) return httpError('forbidden: provision scope required', 403);
    // mint-token gives no provisioning token to an admin; this covers one promoted later.
    if (id.isAdmin) return httpError('forbidden: an admin account cannot hold a provisioning token', 403);
    return null;
  }
}

let cached: { key: object; mw: Middleware } | null = null;

/** The Middleware for the process-wide app() (rebuilt after initApp()). */
export function middleware(): Middleware {
  const a = app();
  if (cached?.key !== a) {
    cached = {
      key: a,
      mw: new Middleware({
        sessions: a.sessions,
        store: a.store,
        oauthEnabled: a.oauth !== null,
        resourceMetadataUrl: a.config.publicUrl.replace(/\/+$/, '') + '/.well-known/oauth-protected-resource',
      }),
    };
  }
  return cached.mw;
}

export const requireAuth = (event: GateEvent) => middleware().requireAuth(event);
export const requireAuthAPI = (event: GateEvent) => middleware().requireAuthAPI(event);
export const requireAdmin = (event: GateEvent) => middleware().requireAdmin(event);
