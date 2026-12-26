// The authenticated principal for a request (Go: internal/auth/identity.go).
// userId === '' means anonymous. isAdmin always comes from the users row,
// never from a cookie, so revocation takes effect immediately.
import type { TokenScope } from './token-policy';

export type IdentitySource = '' | 'session' | 'token';

export interface Identity {
  userId: string;
  username: string;
  email: string;
  name: string;
  avatarUrl: string;
  isAdmin: boolean;
  source: IdentitySource;
  tokenScopes?: TokenScope[];
  /** Authenticated parent lifetime; null means permanent. */
  tokenExpiresAt?: Date | null;
}

export const anonymous = (): Identity => ({ userId: '', username: '', email: '', name: '', avatarUrl: '', isAdmin: false, source: '' });
export const authenticated = (i: Identity) => i.userId !== '';

/** Sessions and open mode retain their existing grants. Tokens fail closed. */
export const hasScope = (id: Identity, scope: TokenScope): boolean => id.source !== 'token' || (id.tokenScopes ?? []).includes(scope);
