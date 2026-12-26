// Production entry point: maps the Go server's environment contract onto
// adapter-node's, then starts the SvelteKit build.
//
// The deployment (deployment paste/release.yaml) sets LISTEN=":8080",
// PUBLIC_URL, TRUST_PROXY etc. exactly as it did for the Go binary. adapter-node
// reads HOST/PORT/ORIGIN/*_HEADER instead, and reads them when build/index.js
// is imported, so they are set here first. Explicit adapter-node variables win.
//
//   LISTEN "[host]:port"  -> HOST (default 0.0.0.0), PORT
//   PUBLIC_URL            -> ORIGIN (absolute URLs, CSRF origin checks)
//   TRUST_PROXY=true      -> PROTOCOL_HEADER / HOST_HEADER / ADDRESS_HEADER
//                            (X-Forwarded-*), XFF_DEPTH=1
//   BODY_SIZE_LIMIT       -> Infinity: the app enforces MAX_BODY_BYTES itself
//   KEEP_ALIVE_TIMEOUT    -> just over an hour. The gateway must close an idle
//                            connection first: if Node does, a request already
//                            on its way meets a closed socket and the gateway
//                            answers 503 (paste#38). Cilium's
//                            proxy-idle-timeout-seconds is 60 here.
const env = process.env;

if (!env.PORT) {
  const listen = env.LISTEN || ':8080';
  const i = listen.lastIndexOf(':');
  const host = i >= 0 ? listen.slice(0, i) : '';
  const port = i >= 0 ? listen.slice(i + 1) : listen;
  env.PORT = port || '8080';
  if (!env.HOST) env.HOST = host.replace(/^\[(.*)\]$/, '$1') || '0.0.0.0';
}

if (!env.ORIGIN) env.ORIGIN = (env.PUBLIC_URL || 'http://localhost:8080').replace(/\/+$/, '');

if (['1', 'true', 'yes', 'on'].includes((env.TRUST_PROXY || '').toLowerCase())) {
  env.PROTOCOL_HEADER ??= 'x-forwarded-proto';
  env.HOST_HEADER ??= 'x-forwarded-host';
  env.ADDRESS_HEADER ??= 'x-forwarded-for';
  env.XFF_DEPTH ??= '1';
}

env.BODY_SIZE_LIMIT ??= 'Infinity';
env.KEEP_ALIVE_TIMEOUT ??= '3660';

await import(new URL('../build/index.js', import.meta.url).href);
