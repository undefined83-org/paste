// Browser-bound GitLab OAuth. Provider tokens are used only during callback.
import { log } from '../logging';
import { AuthError, gitlab, loginFlow, safeReturnTo, type CallbackResult } from '@paste/auth';
import type { RequestEvent } from '@sveltejs/kit';
import type { Config } from '#lib/server/config.ts';
import { DeactivatedUserError, UsernameReservedError, type Store, type User } from '#lib/server/storage/index.ts';
import { counters } from './counters';
import { SessionStore, setAuthCookie } from './session';
import { httpError, redirect } from './http';

export type GitLabUser = Pick<User, 'id' | 'username' | 'email' | 'name' | 'avatarUrl'>;
// Keep REST numeric subjects; openid would switch the SDK to ID-token identity.
export const SCOPES = ['read_user'];
export const FLOW_COOKIE = 'paste_login_flow';

export interface OAuthOptions {
  gitlabUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUrl: string;
  allowedUsers?: string[];
  store: Store;
  sessions: SessionStore;
  fetch?: typeof fetch;
}

export class OAuth {
  readonly gitlabUrl: string;
  readonly identityIssuer: string;
  readonly redirectUrl: string;
  readonly allowedUsers: Set<string>;
  readonly store: Store;
  readonly sessions: SessionStore;
  private readonly options: OAuthOptions;

  constructor(opts: OAuthOptions | { config: Config; store: Store; sessions: SessionStore; fetch?: typeof fetch }) {
    const o: OAuthOptions = 'config' in opts ? {
      gitlabUrl: opts.config.gitlabUrl, clientId: opts.config.gitlabClientId,
      clientSecret: opts.config.gitlabClientSecret,
      redirectUrl: opts.config.publicUrl.replace(/\/+$/, '') + '/auth/callback',
      allowedUsers: opts.config.allowedUsers, store: opts.store, sessions: opts.sessions, fetch: opts.fetch,
    } : opts;
    this.options = o;
    this.gitlabUrl = o.gitlabUrl.replace(/\/+$/, '');
    this.identityIssuer = issuerOf(this.gitlabUrl);
    this.redirectUrl = o.redirectUrl;
    this.allowedUsers = new Set((o.allowedUsers ?? []).map((u) => u.toLowerCase()));
    this.store = o.store;
    this.sessions = o.sessions;
  }

  issuer(): string { return this.gitlabUrl; }
  authorizeEndpoint(): string { return this.gitlabUrl + '/oauth/authorize'; }
  tokenEndpoint(): string { return this.gitlabUrl + '/oauth/token'; }

  private flow(onAvatar?: (avatar: string) => void) {
    const fetcher = this.options.fetch ?? fetch;
    const provider = gitlab({
      url: this.gitlabUrl, clientId: this.options.clientId, clientSecret: this.options.clientSecret,
      scopes: SCOPES, timeoutMs: 15_000,
      fetch: async (input, init) => {
        const response = await fetcher(input, init);
        // SDK identity deliberately excludes avatar_url. Preserve Paste's profile
        // decoration from the same REST response; never derive identity here.
        if (onAvatar && String(input) === this.gitlabUrl + '/api/v4/user' && response.ok) {
          const text = await response.clone().text();
          if (Buffer.byteLength(text) <= 64 * 1024) {
            try {
              const profile = JSON.parse(text);
              if (typeof profile?.avatar_url === 'string') onAvatar(profile.avatar_url);
            } catch { /* The SDK rejects an invalid provider response. */ }
          }
        }
        return response;
      },
    });
    return loginFlow({
      provider, publicUrl: this.redirectUrl, callbackPath: '/auth/callback', cookieName: FLOW_COOKIE,
      secret: this.sessions.sdkSecret, ttlSeconds: 15 * 60,
      excludeReturnTo: ['/auth'], counters,
    });
  }

  login(event: Pick<RequestEvent, 'request' | 'url' | 'cookies'>): Response {
    const started = this.flow().start({
      returnTo: safeReturnTo(event.url.searchParams.get('redirect'), { publicUrl: this.redirectUrl }),
    });
    setAuthCookie(event.cookies, started.setCookie, this.sessions.secure);
    return redirect(event.request, started.location, 302);
  }

  async callback(event: Pick<RequestEvent, 'request' | 'url' | 'cookies'>): Promise<Response> {
    let avatarUrl = '';
    const flow = this.flow((avatar) => { avatarUrl = avatar; });
    let result: CallbackResult;
    try {
      result = await flow.callback(event.request, event.url, { identify: true });
    } catch (e) {
      if (e instanceof AuthError) {
        // Missing/consumed/foreign state never signs in; a retry starts again.
        if (e.code === 'invalid_login_state' || e.code === 'login_expired') {
          return redirect(event.request, event.url.searchParams.has('code')
            && await this.sessions.fromRequest(event.request) ? '/' : '/auth/login', 302);
        }
        return httpError(e.code, e.status);
      }
      return httpError('Sign-in could not be completed. The administrator has the details.', 500);
    } finally {
      // Also clear on provider refusal, invalid state and storage failures.
      setAuthCookie(event.cookies, flow.clearCookie, this.sessions.secure);
    }
    const profile = result.identity!;
    const user: GitLabUser = {
      id: profile.subject, username: profile.username ?? '', email: profile.email ?? '',
      name: profile.name ?? '', avatarUrl,
    };
    if (this.allowedUsers.size > 0 && !this.allowedUsers.has(user.username.toLowerCase())) {
      return httpError('user not allowed', 403);
    }
    let userId: string;
    try {
      // (issuer, subject), never the numeric id alone: ids are per instance
      // (paste#18).
      const r = this.store.signInGitLab(this.identityIssuer, user.id, {
        username: user.username, email: user.email, name: user.name, avatarUrl: user.avatarUrl,
      });
      userId = r.userId;
      if (r.movedAside) {
        // Logged for the administrator: the old row keeps its pastes and tokens
        // under a moved-aside name until `paste-admin relink-user` joins them.
        log.warn(
          { user_id: userId, username: user.username, stale_user_id: r.movedAside.id, stale_username_now: r.movedAside.username },
          'sign_in_username_moved_aside',
        );
      }
    } catch (e) {
      if (e instanceof DeactivatedUserError) {
        log.warn({ issuer: this.identityIssuer, subject: user.id, user_id: e.userId }, 'sign_in_refused_deactivated');
        return httpError('This Paste account is deactivated. Ask the administrator.', 403);
      }
      if (e instanceof UsernameReservedError) {
        log.warn({ issuer: this.identityIssuer, subject: user.id, username: user.username }, 'sign_in_refused_username_reserved');
        return httpError('This username belongs to a local Paste account, so it cannot be used to sign in with GitLab. Ask the administrator.', 409);
      }
      // The person signing in gets a generic answer; the log gets the error's category and code.
      log.error({ err: e, issuer: this.identityIssuer, subject: user.id }, 'sign_in_failed');
      return httpError('Sign-in could not be completed. The administrator has the details.', 500);
    }
    await this.sessions.setCookie(event.cookies, {
      userId, username: user.username, email: user.email, name: user.name, avatarUrl: user.avatarUrl,
    });
    return redirect(event.request, safeReturnTo(result.returnTo, { publicUrl: this.redirectUrl }) ?? '/', 302);
  }

  /** POST /auth/logout: revoke the record before clearing the browser cookie. */
  async logout(event: Pick<RequestEvent, 'request' | 'cookies'>): Promise<Response> {
    await this.sessions.clear(event.cookies, event.request);
    return redirect(event.request, '/auth/signed-out', 302);
  }
}

/** Paste's existing issuer namespace is the lower-cased host, including port. */
export function issuerOf(gitlabUrl: string): string {
  return new URL(gitlabUrl).host.toLowerCase();
}
