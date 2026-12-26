// Byte-level ports of the two net/http response helpers the auth code
// uses: http.Error and http.Redirect. The Go server's 401/403/302 bodies
// and headers come from these, so clients see exactly the same bytes.

/** Go http.Error: text/plain body `msg + "\n"` with nosniff. */
export function httpError(msg: string, status: number, headers: HeadersInit = {}): Response {
  const h = new Headers(headers);
  h.set('Content-Type', 'text/plain; charset=utf-8');
  h.set('X-Content-Type-Options', 'nosniff');
  return goResponse(msg + '\n', status, h);
}

const STATUS_TEXT: Record<number, string> = {
  301: 'Moved Permanently',
  302: 'Found',
  303: 'See Other',
  307: 'Temporary Redirect',
  308: 'Permanent Redirect',
};

/** Go path.Clean. */
export function cleanPath(p: string): string {
  if (p === '') return '.';
  const rooted = p.startsWith('/');
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else if (!rooted) out.push('..');
      continue;
    }
    out.push(seg);
  }
  const joined = out.join('/');
  if (rooted) return '/' + joined;
  return joined === '' ? '.' : joined;
}

function htmlEscape(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&#34;', "'": '&#39;' })[c]!,
  );
}

// Go hexEscapeNonASCII: every byte >= 0x80 becomes %XX (uppercase).
function hexEscapeNonASCII(s: string): string {
  if (!/[^\x00-\x7f]/.test(s)) return s;
  let out = '';
  for (const b of Buffer.from(s, 'utf8')) {
    out += b >= 0x80 ? '%' + b.toString(16).toUpperCase().padStart(2, '0') : String.fromCharCode(b);
  }
  return out;
}

// Mirrors whether Go's url.Parse yields an empty scheme and host. Only the
// shapes our callers can produce matter: absolute http(s) URLs (GitLab
// authorize URL) and site-relative paths.
function hasSchemeOrHost(u: string): boolean {
  if (u.startsWith('//')) return true;
  return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(u);
}

/**
 * Go http.Redirect. Relative targets are resolved against the request
 * path and path.Clean'ed (trailing slash preserved, query kept verbatim);
 * GET gets the short HTML body, other methods none.
 */
export function redirect(request: Request, location: string, status = 302, headers: HeadersInit = {}): Response {
  let url = location;
  if (!hasSchemeOrHost(url)) {
    let oldpath = new URL(request.url).pathname;
    if (oldpath === '') oldpath = '/';
    if (url === '' || url[0] !== '/') {
      const olddir = oldpath.slice(0, oldpath.lastIndexOf('/') + 1);
      url = olddir + url;
    }
    let query = '';
    const i = url.indexOf('?');
    if (i !== -1) {
      query = url.slice(i);
      url = url.slice(0, i);
    }
    const trailing = url.endsWith('/');
    url = cleanPath(url);
    if (trailing && !url.endsWith('/')) url += '/';
    url += query;
  }
  const h = new Headers(headers);
  const hadCT = h.has('Content-Type');
  h.set('Location', hexEscapeNonASCII(url));
  const method = request.method;
  if (!hadCT && (method === 'GET' || method === 'HEAD')) {
    h.set('Content-Type', 'text/html; charset=utf-8');
  }
  const body = !hadCT && method === 'GET'
    ? '<a href="' + htmlEscape(url) + '">' + (STATUS_TEXT[status] ?? '') + '</a>.\n\n'
    : null;
  return goResponse(body, status, h);
}

/**
 * net/http adds Content-Length to a small body the handler never flushed
 * (and "0" to an empty non-HEAD reply). Node does not for a string body.
 */
export function goResponse(body: string | null, status: number, headers: HeadersInit = {}, method = 'GET'): Response {
  const h = new Headers(headers);
  if (method !== 'HEAD' && status !== 204 && status !== 304) {
    h.set('Content-Length', String(body === null ? 0 : Buffer.byteLength(body)));
  }
  return new Response(body, { status, headers: h });
}

/** Go url.QueryEscape. */
export function queryEscape(s: string): string {
  let out = '';
  for (const b of Buffer.from(s, 'utf8')) {
    const c = String.fromCharCode(b);
    if (/[A-Za-z0-9\-_.~]/.test(c)) out += c;
    else if (c === ' ') out += '+';
    else out += '%' + b.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

