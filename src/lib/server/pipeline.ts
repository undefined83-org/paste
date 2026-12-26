// Request-pipeline pieces used by src/hooks.server.ts (Go: cmd/server/main.go).
// Kept out of the hooks file so tests can drive them and hooks only
// exports what SvelteKit expects.
import { isSameOrigin } from '@paste/auth';
import { deLocalizeUrl } from '#lib/paraglide/runtime.js';
import { SESSION_COOKIE } from './auth/session';
import type { RequestEvent } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { app, type App } from '#lib/server/app.ts';
import { middleware, bearerValue, MaxBytesError, type Middleware } from '#lib/server/auth/middleware.ts';
import { hashToken } from '#lib/server/auth/token.ts';
import { parseTokenPolicy, PROVISION_SCOPE } from './auth/token-policy';
import { tokenRouteGate } from './token-route-gate';
import { matchRoute, STANDARD_METHODS } from '#lib/server/gate.ts';
import { goResponse, httpError } from '#lib/server/auth/http.ts';
import { writeError } from './api/http';
import { compress } from '#lib/server/compress.ts';
import { serverError } from './api/errors';
import { isPurgeDisabled } from './config';
import { errorContext, logFailure } from './errors';
import {
  currentProcessCounters,
  recordHttpRequest,
  renderMetrics,
  startMetricsServer,
  type MetricsServerHandle,
} from './metrics';

// ---------- logging (stdout, JSON lines; never tokens or cookies) ----------

export { log } from './logging';
import { log, logUrl } from './logging';

// ---------- request id (chi middleware.RequestID) ----------

const reqIdPrefix = (() => {
  let host = 'localhost';
  try {
    host = hostname() || host;
  } catch {
    /* keep default */
  }
  let b64 = '';
  while (b64.length < 10) b64 = randomBytes(12).toString('base64').replace(/[+/]/g, '');
  return host + '/' + b64.slice(0, 10);
})();
let reqIdCounter = 0;

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;

export function requestId(request: Request): string {
  const incoming = request.headers.get('x-request-id');
  if (incoming && SAFE_REQUEST_ID_RE.test(incoming)) return incoming;
  reqIdCounter++;
  return `${reqIdPrefix}-${String(reqIdCounter).padStart(6, '0')}`;
}

// Honor forwarding headers only when TRUST_PROXY is enabled, preferring adapter-node's
// getClientAddress() (which respects ADDRESS_HEADER and XFF_DEPTH).
function realIP(event: RequestEvent, trustProxy: boolean): string {
  try {
    const addr = event.getClientAddress();
    if (addr) return addr;
  } catch {
    /* unavailable in unit tests or synthetic RequestEvents */
  }
  if (!trustProxy) return '';
  const h = event.request.headers;
  const xff = h.get('x-forwarded-for');
  return h.get('true-client-ip') || h.get('x-real-ip') || (xff ? xff.split(',').at(-1)!.trim() : '');
}

// ---------- body size (chi middleware.RequestSize = http.MaxBytesReader) ----------

/** How long a refused upload may keep sending after its response. */
const DRAIN_MS = 30_000;

/** The source readers of limitBody requests not yet read to their end. */
const unfinishedBodies = new WeakMap<Request, ReadableStreamDefaultReader<Uint8Array>>();

/**
 * Wraps the body so reading more than `limit` bytes errors with
 * MaxBytesError('http: request body too large'), like http.MaxBytesReader.
 * A declared Content-Length over the limit errors on the first read, before a
 * byte of it is taken. Nothing is read up front; handlers see the error when
 * they read.
 *
 * Neither the error nor a handler's cancel reaches the source: SvelteKit's
 * cancel destroys the socket, the response is lost, and the gateway answers
 * 503 in place of the handler's error (paste#38). `drainBody` deals with
 * whatever is left unread.
 */
export function limitBody(request: Request, limit: number): Request {
  if (limit <= 0 || request.body === null) return request;
  const reader = request.body.getReader();
  const declared = Number(request.headers.get('content-length') ?? NaN);
  let seen = 0;
  const limited = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (declared > limit) {
          controller.error(new MaxBytesError(limit));
          return;
        }
        try {
          const { done, value } = await reader.read();
          if (done) {
            unfinishedBodies.delete(limited);
            controller.close();
            return;
          }
          const room = limit - seen;
          seen += value.byteLength;
          if (seen > limit) {
            if (room > 0) controller.enqueue(value.subarray(0, room));
            controller.error(new MaxBytesError(limit));
            return;
          }
          controller.enqueue(value);
        } catch (e) {
          controller.error(e);
        }
      },
    }, { highWaterMark: 0 }),
    signal: request.signal,
    duplex: 'half',
  });
  unfinishedBodies.set(limited, reader);
  return limited;
}

/**
 * Discards what a finished request left unread. A client still sending when
 * the connection closes gets a write error instead of the response, so the
 * rest is taken in the background; a client that keeps going past `ms` loses
 * the connection. Reading to the end also leaves the connection reusable.
 */
export async function drainBody(request: Request, ms = DRAIN_MS): Promise<void> {
  const reader = unfinishedBodies.get(request);
  if (!reader) return;
  unfinishedBodies.delete(request);
  const timer = setTimeout(() => {
    void reader.cancel().catch(() => {
      // Client already closed or stream errored before the drain timeout fired.
    });
  }, ms);
  timer.unref();
  try {
    for (;;) if ((await reader.read()).done) return;
  } catch {
    // The client went away.
  } finally {
    clearTimeout(timer);
  }
}

// SvelteKit routes on decode_pathname(reroute(url)), where reroute strips any
// Paraglide locale prefix via deLocalizeUrl (src/hooks.ts). The central gate,
// CSRF check, live-page guard, and form rewriter must look at the exact same
// resolved path, or a localized prefix (/en/...) or percent-encoded path could
// reach a gated route ungated.
export function routedPath(url: URL | string): string {
  const target = typeof url === 'string' ? new URL(url, 'http://localhost') : url;
  const localized = deLocalizeUrl(target).pathname;
  try {
    return localized.split('%25').map(decodeURI).join('%25');
  } catch {
    return localized;
  }
}

// ---------- gate ----------

/**
 * Applies chi's routing decision for (method, path): 405 for a known path
 * with an unregistered method (before auth, as chi did), 404 fall-through
 * to SvelteKit for unknown paths, else the route's group gate.
 */
export function gate(event: RequestEvent, mw: Middleware, oauthEnabled: boolean): Response | null {
  const method = event.request.method;
  if (!STANDARD_METHODS.has(method)) return goResponse(null, 405, {}, method);
  const path = routedPath(event.url);
  const m = matchRoute(method, path, oauthEnabled);
  if (m.kind === 'method-not-allowed') {
    const h = new Headers();
    for (const a of m.allow) h.append('Allow', a);
    return goResponse(null, 405, h, method); // chi: w.Write(nil) -> Content-Length: 0
  }
  // A provisioning token opens its one route and nothing else. This comes before the
  // fall-through (and after 405, which runs nothing): SvelteKit also serves paths this
  // table does not list (a page's __data.json, a trailing slash), and their loads read
  // the caller's account.
  const id = event.locals.identity;
  if (id.source === 'token' && id.tokenScopes?.includes(PROVISION_SCOPE) && (m.kind === 'not-found' || m.gate !== 'provision')) {
    const message = 'forbidden: this token only provisions accounts';
    return path.startsWith('/api/') ? writeError(403, message) : httpError(message, 403);
  }
  if (m.kind === 'not-found') return null;
  const scopeGate = () => tokenRouteGate(event, mw.opts.store, m, path);
  switch (m.gate) {
    case 'public':
    case 'oauth':
      return scopeGate();
    case 'api':
      return (oauthEnabled || bearerValue(event.request) !== null ? mw.requireAuthAPI(event) : null) ?? scopeGate();
    case 'web':
      return (oauthEnabled || bearerValue(event.request) !== null ? mw.requireAuth(event) : null) ?? scopeGate();
    case 'admin':
      return mw.requireAuthAPI(event) ?? mw.requireAdmin(event) ?? scopeGate();
    case 'provision':
      return mw.requireAuthAPI(event) ?? mw.requireProvision(event);
  }
}

// Check browser writes before identity resolution, including expired/invalid
// cookies and logout without a session. Bearer clients authenticate separately.
export function crossSiteForm(event: RequestEvent, publicUrl = app().config.publicUrl): Response | null {
  const { request, url } = event;
  const isLogout = routedPath(url) === '/auth/logout';
  // Logout always acts on a browser cookie, even with an Authorization header.
  if (!isLogout && bearerValue(request) !== null) return null;
  const hasSessionCookie = request.headers.get('cookie')?.split(';').some((part) => {
    const eq = part.indexOf('=');
    return eq >= 0 && part.slice(0, eq).trim() === SESSION_COOKIE;
  });
  const browserWrite = hasSessionCookie || isLogout;
  if (!browserWrite || isSameOrigin(request, publicUrl)) return null;
  return new Response(`Cross-site ${request.method} submissions are forbidden`, { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

/**
 * SvelteKit 3 types RequestEvent.request as read-only, but the event is a plain
 * object that resolve() reads afterwards, so replacing the request still works.
 */
function replaceRequest(event: RequestEvent, request: Request): void {
  (event as { request: Request }).request = request;
}

/**
 * The no-JS form POSTs (the gate's 'web' POST routes) are SvelteKit form
 * actions. Go treated every client like a browser there: always a 302 /
 * HTML reply, and r.ParseForm on a non-form body simply sees an empty form.
 * SvelteKit instead answers a JSON envelope unless Accept prefers
 * text/html, and 415s a non-form Content-Type. Rewrite those requests so
 * SvelteKit behaves like Go; browsers already send both headers.
 */
export function goFormRequest(event: RequestEvent, oauthEnabled: boolean): void {
  const req = event.request;
  if (req.method !== 'POST') return;
  const m = matchRoute('POST', routedPath(event.url), oauthEnabled);
  if (m.kind !== 'route' || m.gate !== 'web') return;
  const h = new Headers(req.headers);
  h.set('Accept', 'text/html');
  const type = h.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
  const isForm = type === 'application/x-www-form-urlencoded' || type === 'multipart/form-data';
  if (!isForm) {
    h.set('Content-Type', 'application/x-www-form-urlencoded');
    h.delete('Content-Length');
  }
  replaceRequest(event, new Request(req.url, {
    method: 'POST',
    headers: h,
    body: isForm ? req.body : '',
    signal: req.signal,
    duplex: 'half',
  }));
}

/**
 * Go's html/template pages answer `text/html; charset=utf-8` with no ETag
 * and (being chunked) no Content-Length. SvelteKit's page/error responses
 * say bare `text/html` and add an ETag; normalise those.
 */
export function goHtmlHeaders(res: Response): Response {
  if (res.headers.get('content-type') !== 'text/html') return res;
  const h = new Headers(res.headers);
  h.set('Content-Type', 'text/html; charset=utf-8');
  h.delete('ETag');
  h.delete('Content-Length');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

/**
 * The password card (paste#13) is an error page: never cache it, and say
 * when the next guess will be checked once guesses ran out.
 */
export function passwordCardHeaders(event: RequestEvent, res: Response): Response {
  const card = event.locals.passwordCard;
  if (!card) return res;
  const h = new Headers(res.headers);
  h.set('Cache-Control', 'no-store');
  h.set('X-Robots-Tag', 'noindex, nofollow');
  if (card.retryAfter) h.set('Retry-After', String(card.retryAfter));
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

/**
 * Server-Timing (paste#26): `app` is the request up to a finished response (gate, load,
 * render), `compress` the encoding after it. Comparing them with the client's time to first
 * byte separates the app from the network and ingress. Names are fixed; nothing about the
 * request is recorded. Error responses carry none: a private paste you may not see must stay a
 * 404 indistinguishable from a missing one, and a precise server time would help tell them apart.
 */
export function withServerTiming(res: Response, appMs: number, compressMs: number): Response {
  if (res.status >= 400) return res;
  const f = (n: number) => (Math.round(n * 10) / 10).toFixed(1);
  const h = new Headers(res.headers);
  h.set('Server-Timing', `app;dur=${f(appMs)}, compress;dur=${f(compressMs)}`);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

/** The whole per-request pipeline; src/hooks.server.ts `handle` is this. */
export const handleRequest: Handle = async ({ event, resolve }) => {
  const start = performance.now();
  const a = app();
  const mw = middleware();
  event.locals.requestId = requestId(event.request);

  const resolvedPath = routedPath(event.url);
  const limited = limitBody(event.request, a.config.maxBody);
  let response: Response;
  try {
    replaceRequest(event, limited);
    const originError = crossSiteForm(event, a.config.publicUrl);
    if (!originError) event.locals.identity = await mw.identityFromRequest(event.request, /\/page$/.test(resolvedPath) ? undefined : event.cookies);
    const early = originError ?? gate(event, mw, a.oauth !== null);
    if (!early) goFormRequest(event, a.oauth !== null);
    response = early ?? (await resolve(event, {
      // Read at transform time (after load), so only a successful account /
      // agents load that set the flag gets the attribute; error pages don't.
      transformPageChunk: ({ html }) => event.locals.settingsRailPersistent
        ? html.replace(
            '<body data-sveltekit-preload-data="hover">',
            '<body data-sveltekit-preload-data="hover" data-settings-rail="persistent">',
          )
        : html,
    }));
    if (/\/page$/.test(resolvedPath)) response.headers.delete('set-cookie');
    response = goHtmlHeaders(response);
    response = passwordCardHeaders(event, response);
    const handled = performance.now();
    response = await compress(event.request, response, event.route.id);
    response = withServerTiming(response, handled - start, performance.now() - handled);
  } catch (e) {
    logRequest(event, 500, start, a.config.trustProxy);
    if (resolvedPath.startsWith('/api/')) return serverError(event, e);
    logFailure(errorContext(event.locals.requestId), e);
    throw e;
  } finally {
    // event.request may be goFormRequest's copy; the tracked one is ours.
    void drainBody(limited);
  }
  logRequest(event, response.status, start, a.config.trustProxy);
  return response;
};

export function logRequest(event: RequestEvent, status: number, start: number, trustProxy = app().config.trustProxy): void {
  recordHttpRequest(status);
  log.info({
    request_id: event.locals.requestId,
    method: event.request.method,
    // No query string, and no token hash from /api/tokens/<hash>: never log what a client might put there.
    path: event.url.pathname.replace(/[0-9a-f]{64}/g, '<hash>'),
    status,
    duration_ms: Math.round((performance.now() - start) * 1000) / 1000,
    remote: realIP(event, trustProxy),
  }, 'request');
}

// ---------- startup (Go main()) ----------

let purgeTimer: ReturnType<typeof setInterval> | null = null;
let metricsServer: MetricsServerHandle | null = null;

export function buildMetricsText(a: App = app()): string {
  const counters = currentProcessCounters();
  try {
    a.store.ready();
  } catch {
    return renderMetrics({ ready: false, ...counters });
  }
  return renderMetrics({
    ready: true,
    store: a.store.metricsSnapshot(),
    ...counters,
  });
}

/**
 * Go main() boot tasks: ensure the local admin, seed the bootstrap token
 * if the admin has none, start the 10-minute expired-paste purge. Any
 * failure is fatal, like Go's os.Exit(1).
 */
export function startup(a: App = app()): void {
  const admin = a.store.ensureLocalAdmin(a.config.adminUsername, 'Local Admin');
  log.info({ id: admin.id, username: admin.username }, 'local_admin_ensured');

  // Before the server listens (adapter-node awaits init), so /readyz only passes once search is warm (paste#52).
  const warmStart = performance.now();
  try {
    const bytes = a.store.warm();
    log.info({ bytes, duration_ms: Math.round(performance.now() - warmStart) }, 'database_warmed');
  } catch (e) {
    log.warn({ err: (e as Error).message }, 'database_warm_failed');
  }

  if (a.config.adminBootstrapToken !== '') {
    if (!a.store.userHasAnyToken(admin.id)) {
      const created = a.store.ensureTokenForUser(hashToken(a.config.adminBootstrapToken), admin.id, 'bootstrap', parseTokenPolicy(undefined, undefined, a.config.tokenExpiryDays));
      if (created) log.info({ user: admin.id }, 'admin_bootstrap_token_seeded');
    } else {
      log.info({ user: admin.id, reason: 'admin_has_tokens' }, 'admin_bootstrap_token_ignored');
    }
  }

  // PASTE_PURGE=off (paste#6): a server started on a restored copy for a restore drill must
  // not delete anything; the purge removes expired rows AND their objects, and the copy's
  // S3 settings point at the live bucket.
  if (isPurgeDisabled()) {
    // The same goes for conversions a restart interrupted: their copies would land in the bucket.
    log.info({ reason: 'PASTE_PURGE=off' }, 'purge_and_conversion_resume_disabled');
  } else if (!purgeTimer) {
    purgeTimer = setInterval(() => {
      app()
        .store.purgeExpired()
        .then((n) => {
          if (n > 0) log.info({ count: n }, 'expired_pastes_purged');
        })
        .catch((e) => log.error({ err: e }, 'purge_failed'));
      // Ended password-guess windows (paste#68); a live window is never touched.
      try {
        const n = app().store.guesses.prune();
        if (n > 0) log.info({ count: n }, 'guess_limits_pruned');
      } catch (e) {
        log.error({ err: e }, 'guess_limits_prune_failed');
      }
      // Expired Idempotency-Key rows (paste#78, 24 h TTL).
      try {
        const n = app().store.idempotency.prune();
        if (n > 0) log.info({ count: n }, 'idempotency_keys_pruned');
      } catch (e) {
        log.error({ err: e }, 'idempotency_keys_prune_failed');
      }
    }, 10 * 60 * 1000);
    purgeTimer.unref();
    // Conversion jobs (paste#9, paste#37): sweep scratch, fail jobs whose worker is gone, run the
    // queue; the format registry is read from ffmpeg now, not on the first request.
    a.converter.resume();
    if (!a.converter.runsJobs) log.info({ convert_mode: 'worker' }, 'conversions_run_in_worker');
    else void a.converter.formats().then(
      (r) => log.info({ formats: Object.fromEntries(r.categories.map((c) => [c.id, c.pairs.length])) }, 'conversion_formats'),
      (e) => log.warn({ err: e }, 'conversion_formats_failed'),
    );
  }

  // Endpoint and bucket only: the credentials never reach a log.
  if (a.store.writesToObjects) log.info({ backend: 's3', store: a.store.objects!.describe }, 'upload_storage');
  else if (a.store.objects) {
    // Rows already in the bucket are still served.
    log.info({ backend: 'fs', store: a.store.objects.describe }, 'upload_storage');
  } else {
    log.info({ backend: 'fs' }, 'upload_storage');
    // Rows already in the bucket need its settings to be served (503
    // without them). Said once, here, rather than per request.
    const stranded = a.store.countObjectRows();
    if (stranded > 0) {
      // They answer 503.
      log.warn({ count: stranded }, 'object_rows_without_s3_settings');
    }
  }

  if (a.config.metricsPort !== undefined && !metricsServer) {
    metricsServer = startMetricsServer(a.config.metricsPort, () => buildMetricsText(app()));
    const stopMetrics = () => {
      const handle = metricsServer;
      metricsServer = null;
      void handle?.close().catch((err: unknown) => log.warn({ err }, 'metrics_close_failed'));
    };
    process.once('SIGTERM', stopMetrics);
    process.once('SIGINT', stopMetrics);
  }

  if (a.oauth || a.oidc) {
    if (a.oauth) {
      const oauth = { gitlab: logUrl(a.config.gitlabUrl), redirect: logUrl(a.oauth.redirectUrl) };
      log.info({ ...oauth, allowed_users: a.config.allowedUsers }, 'oauth_enabled');
    }
    if (a.zitadel) log.info({ issuer: a.config.zitadel.issuer, users: a.config.zitadel.users.size }, 'zitadel_enabled');
    const { oidc } = a.config;
    if (a.oidc) log.info({ issuer: oidc.issuer, allowlist: oidc.allowedUsers.length }, 'oidc_enabled');
  } else log.warn('open_mode_no_oauth'); // Open mode (local bearer-token auth for API/MCP; no browser SSO).
}
