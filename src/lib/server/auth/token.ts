// Go: HashToken / RandomState in internal/auth/session.go and
// CreateAPIToken in internal/auth/middleware.go.
import { createHash, randomBytes } from 'node:crypto';
import type { Store } from '#lib/server/storage/index.ts';
import { parseTokenPolicy, type TokenPolicy } from './token-policy';

/**
 * Lowercase hex SHA-256 of an API token. Only the hash is persisted, so a
 * DB compromise doesn't yield usable bearer tokens.
 */
export function hashToken(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

/** URL-safe random string (base64url, no padding) of n random bytes. */
export function randomState(n: number): string {
  return randomBytes(n).toString('base64url');
}

/**
 * Stores the hash of a freshly minted raw token for the user (Go
 * auth.CreateAPIToken). The raw token is the caller's to show once.
 */
export function createAPIToken(store: Store, userId: string, name: string, raw: string, policy: TokenPolicy = parseTokenPolicy()): void {
  if (raw === '') throw new Error('token: empty');
  if (name === '') name = 'unnamed';
  store.createToken(hashToken(raw), userId, name, policy);
}
