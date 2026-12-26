import type { Handle, HandleServerError, ServerInit } from '@sveltejs/kit/hooks';

// Request pipeline and startup (Go: cmd/server/main.go).
//
// chi middleware chain, in order:  Recoverer -> RequestID -> RealIP ->
// Logger -> RequestSize(MaxBody) -> auth.Inject -> route group gate.
// Here: request id, body-size limit, identity injection, then the central
// gate from $lib/server/gate (the full path -> gate table is documented
// there), then SvelteKit routing, then one JSON log line per request.
//
// Routes must not re-implement the group gates; they only apply per-object
// checks (CanAccess, ownership) exactly like the Go handlers did.
import { errorContext, logFailure } from '#lib/server/errors.ts';
import { handleRequest, log, startup } from '#lib/server/pipeline.ts';
import { configKey } from '#lib/server/config.ts';
import { app } from '#lib/server/app.ts';
import { renderObservatoryScriptTag } from '#lib/server/observatory.ts';
import { paraglideMiddleware } from '#lib/paraglide/server.js';
import { getTextDirection } from '#lib/paraglide/runtime.js';

export const handle: Handle = ({ event, resolve }) => {
  // Pass a bodyless copy so paraglideMiddleware never tees or buffers streaming upload bodies.
  const probe = new Request(event.request.url, {
    method: event.request.method,
    headers: event.request.headers,
  });
  return paraglideMiddleware(probe, ({ locale }) =>
    handleRequest({
      event,
      resolve: (e, opts) =>
        resolve(e, {
          ...opts,
          transformPageChunk: (input) => {
            const transformed = opts?.transformPageChunk?.(input) ?? input.html;
            const telemetry = renderObservatoryScriptTag(app().config.observatory);
            const apply = (html: string | undefined) =>
              (html ?? input.html)
                .replace('%paraglide.lang%', locale)
                .replace('%paraglide.dir%', getTextDirection(locale))
                .replace('%paste.telemetry%', telemetry);
            return typeof transformed === 'string' ? apply(transformed) : transformed.then(apply);
          },
        }),
    }),
  );
};

// SvelteKit catches route/load exceptions inside resolve(), before the
// outer request pipeline can see them. Keep the real error here.
// SvelteKit 3 also passes errors thrown with error(...) (kind 'app') and validation
// errors here; returning nothing keeps their own body, as SvelteKit 2 did by not
// calling this hook for them.
export const handleError: HandleServerError = ({ kind, error, event }) => {
  if (kind === 'app' || kind === 'validation') return;
  const context = errorContext(event.locals.requestId);
  // A 404 for an unknown route is already in the access line; only a server error is a failure.
  if (kind === 'unknown') logFailure(context, error);
  return { message: 'internal server error', request_id: context.requestId };
};

export const init: ServerInit = () => {
  try {
    startup();
  } catch (e) {
    log.fatal({ err: e, config_key: configKey(e) }, 'startup_failed');
    process.exit(1);
  }
};
