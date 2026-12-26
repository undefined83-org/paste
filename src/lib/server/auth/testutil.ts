// Test helpers: a SvelteKit-like cookie jar and RequestEvent for driving
// auth code and the hooks pipeline without a server.
import { parseCookie, parseSetCookie, stringifySetCookie, type SerializeOptions } from 'cookie';
import type { Cookies, RequestEvent } from '@sveltejs/kit';
import { anonymous } from './identity';

// cookie v2 (SvelteKit 3) splits encode from the Set-Cookie attributes.
function serialize(name: string, value: string, opts?: SerializeOptions): string {
  const { encode, ...attributes } = opts ?? {};
  return stringifySetCookie({ ...attributes, name, value }, encode ? { encode } : undefined);
}

export interface FakeCookies extends Cookies {
  /** Set-Cookie header lines produced so far, serialized like SvelteKit. */
  setCookieHeaders: string[];
}

export function fakeCookies(requestCookieHeader = ''): FakeCookies {
  const incoming = parseCookie(requestCookieHeader, { decode: (s: string) => s });
  const out: string[] = [];
  const jar: FakeCookies = {
    setCookieHeaders: out,
    get: (name, opts) => {
      const v = incoming[name];
      return v === undefined ? undefined : (opts?.decode ?? decodeURIComponent)(v);
    },
    getAll: () => Object.entries(incoming).flatMap(([name, value]) => (value === undefined ? [] : [{ name, value }])),
    set: (name, value, opts) => {
      out.push(serialize(name, value, opts as SerializeOptions));
    },
    delete: (name, opts) => {
      out.push(serialize(name, '', { ...(opts as SerializeOptions), maxAge: 0 }));
    },
    serialize: (name, value, opts) => serialize(name, value, opts as SerializeOptions),
    parse: parseSetCookie,
  };
  return jar;
}

/** Cookie request header carrying the first Set-Cookie's name=value. */
export function cookieHeaderFrom(setCookie: string): string {
  return setCookie.split(';')[0];
}

export function makeEvent(request: Request, params: Record<string, string> = {}): RequestEvent & { cookies: FakeCookies } {
  const cookies = fakeCookies(request.headers.get('cookie') ?? '');
  return {
    request,
    url: new URL(request.url),
    cookies,
    locals: { identity: anonymous(), requestId: '' },
    params,
    route: { id: null },
    platform: undefined,
    isDataRequest: false,
    isSubRequest: false,
    isRemoteRequest: false,
    getClientAddress: () => '127.0.0.1',
    setHeaders: () => {},
    fetch,
    tracing: undefined,
  } as unknown as RequestEvent & { cookies: FakeCookies };
}

/** Attach the jar's Set-Cookie lines to a Response, like SvelteKit does. */
export function withCookies(res: Response, cookies: FakeCookies): Response {
  const h = new Headers(res.headers);
  for (const c of cookies.setCookieHeaders) h.append('Set-Cookie', c);
  return new Response(res.body, { status: res.status, headers: h });
}
