// Generic OpenID Connect sign-in for self-hosted deployments (undefined83-org/paste#83).
// The SDK owns state, PKCE, nonce, and ID token verification; accounts are keyed
// by (issuer host, sub) via Store.signInGitLab with zero vendor lock-in.
import { AuthError, loginFlow, oidc, safeReturnTo, type CallbackResult } from '@paste/auth';
import type { RequestEvent } from '@sveltejs/kit';
import type { Config } from '#lib/server/config.ts';
import {
  DeactivatedUserError,
  UsernameReservedError,
  type Store,
} from '#lib/server/storage/index.ts';
import { log } from '../logging';
import { counters } from './counters';
import { httpError, redirect } from './http';
import { issuerOf } from './oauth';
import { setAuthCookie, type SessionStore } from './session';

export const OIDC_FLOW_COOKIE = 'paste_oidc_flow';
const CALLBACK_PATH = '/auth/oidc/callback';

export interface GenericOidcOptions {
  config: Pick<Config, 'publicUrl' | 'oidc'>;
  store: Store;
  sessions: SessionStore;
  fetch?: typeof fetch;
}

export class GenericOidc {
  private readonly flow: ReturnType<typeof loginFlow>;
  private readonly publicUrl: string;
  private readonly accountIssuer: string;
  private readonly allowedUsers: Set<string>;
  private readonly store: Store;
  private readonly sessions: SessionStore;

  constructor({ config, store, sessions, fetch }: GenericOidcOptions) {
    const o = config.oidc;
    this.publicUrl = config.publicUrl;
    this.accountIssuer = issuerOf(o.issuer);
    this.allowedUsers = new Set(o.allowedUsers.map((u) => u.toLowerCase()));
    this.store = store;
    this.sessions = sessions;
    this.flow = loginFlow({
      provider: oidc({
        id: 'oidc',
        issuer: o.issuer,
        clientId: o.clientId,
        clientSecret: o.clientSecret,
        scopes: o.scopes.length > 0 ? o.scopes : ['openid', 'profile', 'email'],
        authorizationEndpoint: o.authorizationEndpoint,
        tokenEndpoint: o.tokenEndpoint,
        jwksUri: o.jwksUri,
        timeoutMs: 15_000,
        fetch,
      }),
      publicUrl: config.publicUrl,
      callbackPath: CALLBACK_PATH,
      cookieName: OIDC_FLOW_COOKIE,
      secret: sessions.sdkSecret,
      ttlSeconds: 15 * 60,
      excludeReturnTo: ['/auth'],
      counters,
    });
  }

  login(event: Pick<RequestEvent, 'request' | 'url' | 'cookies'>): Response {
    const started = this.flow.start({
      returnTo: safeReturnTo(event.url.searchParams.get('redirect'), { publicUrl: this.publicUrl }),
    });
    setAuthCookie(event.cookies, started.setCookie, this.sessions.secure);
    return redirect(event.request, started.location, 302);
  }

  async callback(event: Pick<RequestEvent, 'request' | 'url' | 'cookies'>): Promise<Response> {
    let result: CallbackResult;
    try {
      result = await this.flow.callback(event.request, event.url);
    } catch (e) {
      if (!(e instanceof AuthError)) {
        log.error({ err: e }, 'oidc_sign_in_failed');
        return httpError('Sign-in could not be completed. The administrator has the details.', 500);
      }
      if (e.code === 'invalid_login_state' || e.code === 'login_expired') {
        return redirect(event.request, '/auth/login', 302);
      }
      return httpError(e.code, e.status);
    } finally {
      setAuthCookie(event.cookies, this.flow.clearCookie, this.sessions.secure);
    }
    const profile = result.identity;
    const subject = profile?.subject ?? '';
    if (!subject) return httpError('OIDC token missing subject claim', 401);
    const username = (profile?.username || profile?.email || subject).trim();
    const email = (profile?.email ?? '').trim();
    const name = (profile?.name ?? '').trim();
    if (this.allowedUsers.size > 0) {
      const candidates = [subject, username, email].map((s) => s.toLowerCase()).filter(Boolean);
      if (!candidates.some((c) => this.allowedUsers.has(c))) {
        log.warn({ issuer: this.accountIssuer, subject }, 'oidc_sign_in_refused');
        return httpError('user not allowed', 403);
      }
    }
    let userId: string;
    try {
      const r = this.store.signInGitLab(this.accountIssuer, subject, { username, email, name });
      userId = r.userId;
    } catch (e) {
      if (e instanceof DeactivatedUserError) {
        log.warn({ issuer: this.accountIssuer, subject, user_id: e.userId }, 'sign_in_refused_deactivated');
        return httpError('This Paste account is deactivated. Ask the administrator.', 403);
      }
      if (e instanceof UsernameReservedError) {
        log.warn({ issuer: this.accountIssuer, subject, username }, 'sign_in_refused_username_reserved');
        return httpError(
          'This username belongs to a local Paste account. Ask the administrator.',
          409,
        );
      }
      log.error({ err: e, issuer: this.accountIssuer, subject }, 'oidc_sign_in_failed');
      return httpError('Sign-in could not be completed. The administrator has the details.', 500);
    }
    await this.sessions.setCookie(event.cookies, {
      userId,
      username,
      email,
      name,
      avatarUrl: '',
    });
    const dest = safeReturnTo(result.returnTo, { publicUrl: this.publicUrl }) ?? '/';
    return redirect(event.request, dest, 302);
  }
}
