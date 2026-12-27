// Response compression for pages and JSON (paste#25). Nothing was compressed:
// the 200-attachment paste page was 423 KB of HTML that gzips to 20 KB. The
// hook encodes the finished body: brotli when the client accepts it, else gzip.
//
// Left alone:
// - byte-serving responses (raw bytes, attachments: they advertise
//   Accept-Ranges, and ranges count identity bytes) and anything already encoded;
// - streams (text/event-stream), which must not be buffered;
// - pages that can carry a secret -- /account and /agents show a new API token
//   once, and no-store marks the password card. Compressing a secret beside
//   attacker-influenced text lets response sizes leak it (BREACH). They are
//   matched on the route SvelteKit resolved, and on the decoded pathname it
//   routes by, so an encoded spelling such as /%61ccount is caught too (#28).
//
// A client that refuses identity (`identity;q=0`, #29) gets the compressed body
// even below MIN_BYTES. When nothing it accepts can be produced -- no supported
// coding, or a response left alone above -- it gets identity anyway: RFC 9110
// 12.5.3 lets a server disregard the header rather than answer 406, and a
// secret page must never be compressed to satisfy it.
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import Negotiator from 'negotiator';
import { deLocalizeUrl } from '#lib/paraglide/runtime.js';

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

/** Below this a compressed body saves nothing worth the header. */
export const MIN_BYTES = 1024;
const COMPRESSIBLE = /^(text\/(html|plain|css|javascript|markdown|csv|xml)|application\/(json|javascript|xml|manifest\+json)|image\/svg\+xml)\b/;
const SECRET_PAGES = /^\/(account|agents)(\/|$)/;

interface NegotiatorWithOptions {
  encoding(available: string[], options?: { preferred?: string[] }): string | undefined;
  encodings(available: string[]): string[];
}

/** The encoding to use for this request, or null. Delegates RFC 9110 §12.5.3 negotiation to negotiator. */
export function pickEncoding(acceptEncoding: string | null): 'br' | 'gzip' | null {
  if (!acceptEncoding) return null;
  const n = new Negotiator({ headers: { 'accept-encoding': acceptEncoding } }) as unknown as NegotiatorWithOptions;
  const chosen = n.encoding(['br', 'gzip', 'identity'], { preferred: ['br', 'gzip'] });
  return chosen === 'br' || chosen === 'gzip' ? chosen : null;
}

/** Whether the client refuses an unencoded body: identity;q=0, or *;q=0 without naming identity. */
export function refusesIdentity(acceptEncoding: string | null): boolean {
  if (!acceptEncoding) return false;
  return new Negotiator({ headers: { 'accept-encoding': acceptEncoding } }).encodings(['identity']).length === 0;
}

/** The decoded, de-localized pathname SvelteKit routes by (reroute + decode_pathname). */
function routedPath(url: URL): string {
  const localized = deLocalizeUrl(url).pathname;
  try {
    return localized.split('%25').map(decodeURI).join('%25');
  } catch {
    return localized;
  }
}

/** Whether this response may be compressed at all (independent of the client). */
export function compressible(request: Request, response: Response, routeId: string | null = null): boolean {
  if (request.method === 'HEAD' || response.status === 204 || response.status === 206 || response.status === 304 || !response.body) return false;
  const h = response.headers;
  if (h.has('content-encoding') || h.has('accept-ranges') || h.has('content-range')) return false;
  if (/no-store/i.test(h.get('cache-control') ?? '')) return false;
  if ((routeId && SECRET_PAGES.test(routeId)) || SECRET_PAGES.test(routedPath(new URL(request.url)))) return false;
  return COMPRESSIBLE.test((h.get('content-type') ?? '').toLowerCase());
}

/** A compressed copy of `response` when it is worth it, else `response` itself. */
export async function compress(request: Request, response: Response, routeId: string | null = null): Promise<Response> {
  if (!compressible(request, response, routeId)) return response;
  const acceptEncoding = request.headers.get('accept-encoding');
  const encoding = pickEncoding(acceptEncoding);
  const headers = new Headers(response.headers);
  headers.append('Vary', 'Accept-Encoding');
  if (!encoding) return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  const raw = Buffer.from(await response.arrayBuffer());
  if (raw.length < MIN_BYTES && !refusesIdentity(acceptEncoding)) {
    return new Response(raw, { status: response.status, statusText: response.statusText, headers });
  }
  const body =
    encoding === 'br'
      ? await brotli(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } })
      : await gzip(raw, { level: 6 });
  headers.set('Content-Encoding', encoding);
  headers.set('Content-Length', String(body.length));
  // A strong validator names exact bytes; these bytes differ per encoding.
  const etag = headers.get('etag');
  if (etag && !etag.startsWith('W/')) headers.set('ETag', `W/${etag}`);
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
