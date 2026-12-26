// An agent's own Zitadel machine user opens a 15-minute browser session as the Paste account it
// already has (deployment#816). ZITADEL_AGENTS lists who may. The SDK checks the token and
// ends the session on the server. Administrator accounts are refused, so this never grants more
// than an ordinary sign-in.
import { agentSessions, AuthError, bearerTokens } from '@paste/auth';
import type { RequestEvent } from '@sveltejs/kit';
import type { Config } from '#lib/server/config.ts';
import { isActive, NotFoundError, type Store, type User } from '#lib/server/storage/index.ts';
import { log } from '../logging';
import { httpError } from './http';
import type { SessionPayload } from './legacy-session';
import { setAuthCookie, type SessionStore } from './session';

export const AGENT_SESSION_SECONDS = 15 * 60;

export interface ZitadelAgentsOptions {
  config: Pick<Config, 'zitadel'>;
  store: Store;
  sessions: SessionStore;
  fetch?: typeof fetch;
}

export class ZitadelAgents {
  private readonly agents;
  private readonly sessions: SessionStore;

  constructor({ config, store, sessions, fetch }: ZitadelAgentsOptions) {
    const { issuer, projectId, agents } = config.zitadel;
    this.sessions = sessions;
    this.agents = agentSessions<SessionPayload>({
      bearer: bearerTokens({
        issuer, jwksUri: `${issuer}/oauth/v2/keys`, audience: projectId, subjects: [...agents.keys()], roles: ['user'], fetch,
      }),
      sessions: sessions.sdk,
      maxAgeSeconds: AGENT_SESSION_SECONDS,
      data: ({ subject }) => {
        const user = account(store, agents.get(subject)!);
        if (!user || !isActive(user) || user.isAdmin) {
          log.warn({ subject, found: user !== null }, 'zitadel_agent_refused');
          throw new AuthError(403, 'forbidden');
        }
        log.info({ subject, user_id: user.id }, 'zitadel_agent_signed_in');
        return { userId: user.id, username: user.username, email: user.email, name: user.name, avatarUrl: user.avatarUrl };
      },
    });
  }

  async exchange(event: Pick<RequestEvent, 'request' | 'cookies'>): Promise<Response> {
    try {
      const { headers } = await this.agents.exchange(event.request);
      for (const [name, value] of headers) if (name.toLowerCase() === 'set-cookie') setAuthCookie(event.cookies, value, this.sessions.secure);
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    } catch (e) {
      if (e instanceof AuthError) return httpError(e.code, e.status);
      throw e;
    }
  }
}

function account(store: Store, id: string): User | null {
  try {
    return store.getUser(id);
  } catch (e) {
    if (e instanceof NotFoundError) return null;
    throw e;
  }
}
