import type { Identity } from './identity';

// Token policy shared by minting, storage and request authorization.
/**
 * `read` and `write` cover pastes. `provision` only opens POST /api/provision/agents and
 * is never combined with them; only `paste-admin mint-token` can issue it.
 */
export type TokenScope = 'read' | 'write' | 'provision';
export const PROVISION_SCOPE = 'provision' as const;
export interface TokenPolicy { expiresAt: Date | null; scopes: TokenScope[] }
export const DEFAULT_TOKEN_EXPIRY_DAYS = 90;
// Token TTL days are exact 24-hour durations (not local calendar days).
const TTL_DAY_MS = 86_400_000;

export class TokenPolicyError extends Error {}

export function tokenExpiryDays(env: Record<string, string | undefined>): number {
  const raw = env.TOKEN_EXPIRY_DAYS ?? String(DEFAULT_TOKEN_EXPIRY_DAYS);
  const days = Number(raw);
  if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(days) || days < 1 || days > 36500) {
    throw new TokenPolicyError('TOKEN_EXPIRY_DAYS must be an integer between 1 and 36500');
  }
  return days;
}

/** Omission defaults to full access. Explicit lists may be empty. Admin is never a scope. */
export function parseTokenScopes(value: unknown = undefined, allowProvision = false): TokenScope[] {
  if (value === undefined) return ['read', 'write'];
  const list = typeof value === 'string' ? value.split(',').map(s => s.trim()) : value;
  if (allowProvision && Array.isArray(list) && list.length === 1 && list[0] === PROVISION_SCOPE) return [PROVISION_SCOPE];
  if (!Array.isArray(list) || list.some(s => s !== 'read' && s !== 'write')) {
    throw new TokenPolicyError('scopes must contain only read and write');
  }
  return (['read', 'write'] as const).filter(s => list.includes(s));
}

/** RFC3339 absolute expiry or "never"; NULL is the storage representation of never. */
export function parseTokenPolicy(expiry?: unknown, scopes?: unknown, days = DEFAULT_TOKEN_EXPIRY_DAYS, now = Date.now(), allowProvision = false): TokenPolicy {
  let expiresAt: Date | null;
  if (expiry === undefined || expiry === '') expiresAt = new Date(now + days * TTL_DAY_MS);
  else if (expiry === 'never') expiresAt = null;
  else {
    if (typeof expiry !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(expiry)) {
      throw new TokenPolicyError('expires_at must be an RFC3339 timestamp or never');
    }
    // Stored in whole seconds, so that is the value checked and answered.
    expiresAt = new Date(Math.floor(new Date(expiry).getTime() / 1000) * 1000);
    // Date.parse normalizes invalid calendar days; reject those too.
    const day = Number(expiry.slice(8, 10));
    const lastDay = new Date(Date.UTC(Number(expiry.slice(0, 4)), Number(expiry.slice(5, 7)), 0)).getUTCDate();
    if (!Number.isFinite(expiresAt.getTime()) || day < 1 || day > lastDay || Number(expiry.slice(11, 13)) > 23 || expiresAt.getTime() <= now) {
      throw new TokenPolicyError('expires_at must be a valid future timestamp');
    }
  }
  return { expiresAt, scopes: parseTokenScopes(scopes, allowProvision) };
}

/** Browser choices are durations; the REST and CLI timestamp parser is unchanged. */
export function parseTokenFormPolicy(expiry: string, scopes: unknown, days: number, now = Date.now()): TokenPolicy {
  switch (expiry) {
    case '': case 'default': return parseTokenPolicy(undefined, scopes, days, now);
    case '30d': return parseTokenPolicy(undefined, scopes, 30, now);
    case '1y': return parseTokenPolicy(undefined, scopes, 365, now);
    case 'never': return parseTokenPolicy('never', scopes, days, now);
    default: throw new TokenPolicyError('invalid token expiry; use default, 30d, 1y, or never');
  }
}

/** A delegated credential cannot outlive the bearer credential that minted it. */
export function assertTokenExpiryWithinParent(policy: TokenPolicy, caller: Identity): void {
  if (caller.source !== 'token') return;
  if (caller.tokenExpiresAt === undefined) throw new TokenPolicyError('parent token expiry unavailable');
  if (caller.tokenExpiresAt !== null && (policy.expiresAt === null || policy.expiresAt.getTime() > caller.tokenExpiresAt.getTime())) {
    throw new TokenPolicyError('expires_at must not be later than the parent token expiry; an expiring token cannot mint a never-expiring token');
  }
}
