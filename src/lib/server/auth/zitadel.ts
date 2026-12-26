// Sign-in through Zitadel, beside GitLab (deployment#816). The SDK owns state, PKCE, the
// nonce and the ID token checks. Paste adds who may enter: ZITADEL_USERS names each Zitadel user
// and the GitLab account they already have here. Nobody else gets in, no account is created or
// changed, and names and email addresses are never compared.
import { AuthError, loginFlow, oidc, safeReturnTo, type CallbackResult } from '@paste/auth';
import type { RequestEvent } from '@sveltejs/kit';
import type { Config } from '#lib/server/config.ts';
import type { Store } from '#lib/server/storage/index.ts';
import { log } from '../logging';
import { counters } from './counters';
import { httpError, redirect } from './http';
import { issuerOf } from './oauth';
import { setAuthCookie, type SessionStore } from './session';

export const ZITADEL_FLOW_COOKIE = 'paste_zitadel_flow';
const CALLBACK_PATH = '/auth/zitadel/callback';

export interface ZitadelOptions {
  config: Pick<Config, 'publicUrl' | 'gitlabUrl' | 'zitadel'>;
  store: Store;
  sessions: SessionStore;
  fetch?: typeof fetch;
}

export class Zitadel {
  private readonly flow: ReturnType<typeof loginFlow>;
  private readonly publicUrl: string;
  private readonly accountIssuer: string;
  private readonly users: ReadonlyMap<string, string>;
  private readonly store: Store;
  private readonly sessions: SessionStore;

  constructor({ config, store, sessions, fetch }: ZitadelOptions) {
    const { issuer, clientId, clientSecret, users } = config.zitadel;
    this.publicUrl = config.publicUrl;
    this.accountIssuer = issuerOf(config.gitlabUrl);
    this.users = users;
    this.store = store;
    this.sessions = sessions;
    this.flow = loginFlow({
      provider: oidc({
        id: 'zitadel', issuer, clientId, clientSecret, scopes: ['openid', 'profile'],
        authorizationEndpoint: `${issuer}/oauth/v2/authorize`,
        tokenEndpoint: `${issuer}/oauth/v2/token`,
        jwksUri: `${issuer}/oauth/v2/keys`,
        timeoutMs: 15_000, fetch,
      }),
      publicUrl: config.publicUrl, callbackPath: CALLBACK_PATH, cookieName: ZITADEL_FLOW_COOKIE,
      secret: sessions.sdkSecret, ttlSeconds: 15 * 60, excludeReturnTo: ['/auth'], counters,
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
        log.error({ err: e }, 'zitadel_sign_in_failed');
        return httpError('Sign-in could not be completed. The administrator has the details.', 500);
      }
      // Missing, used or foreign state never signs in; a retry starts again.
      if (e.code === 'invalid_login_state' || e.code === 'login_expired') return redirect(event.request, '/auth/login', 302);
      return httpError(e.code, e.status);
    } finally {
      setAuthCookie(event.cookies, this.flow.clearCookie, this.sessions.secure);
    }
    const subject = result.identity?.subject ?? '';
    const account = this.users.get(subject);
    const user = account === undefined ? null : this.store.findUserByIdentity(this.accountIssuer, account);
    if (!user) {
      log.warn({ subject, listed: account !== undefined }, 'zitadel_sign_in_refused');
      return httpError('This account has no access to Paste. Ask the administrator.', 403);
    }
    if (user.deactivatedAt) {
      log.warn({ subject, user_id: user.id }, 'sign_in_refused_deactivated');
      return httpError('This Paste account is deactivated. Ask the administrator.', 403);
    }
    await this.sessions.setCookie(event.cookies, {
      userId: user.id, username: user.username, email: user.email, name: user.name, avatarUrl: user.avatarUrl,
    });
    return redirect(event.request, safeReturnTo(result.returnTo, { publicUrl: this.publicUrl }) ?? '/', 302);
  }
}
