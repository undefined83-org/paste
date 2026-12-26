// Operator/agent provisioning (Go: internal/api/admin.go):
//   GET/POST /api/admin/users
//   GET/POST /api/admin/users/{user_id}/tokens
//   DELETE   /api/admin/users/{user_id}/tokens/{hash}
//   POST     /api/admin/users/{user_id}/deactivate | reactivate
// Go mounted these behind RequireAuthAPI + RequireAdmin regardless of OAuth
// mode; here that gate is applied centrally (src/lib/server/gate.ts, 'admin'
// group) before these handlers run, and — as in Go — they don't re-check.
import { serverError } from './errors';
import { app } from '../app';
import { parseTokenPolicy, assertTokenExpiryWithinParent, TokenPolicyError, type TokenPolicy } from '../auth/token-policy';
import { createAPIToken, hashToken } from '#lib/server/auth/token.ts';
import { newToken } from '#lib/server/id.ts';
import { NotFoundError, LOCAL_USER_ID_PREFIX, USER_SOURCE_LOCAL, isActive, type APIToken, type User } from '#lib/server/storage/index.ts';
import { ctx, type ApiEvent } from './api';
import { decodeBody, goStruct, readAndDecodeBody, rfc3339, status, writeError, writeJSON } from './http';
import { hashRequestParts, parseIdempotencyKey, redactMintedTokenBody, withIdempotency } from './idempotency';
import * as schema from '#lib/api/account-schema.ts';

const ONE_MIB = 1 << 20;

export type AdminUserResp = schema.User;

export function toAdminUserResp(u: User): AdminUserResp {
  const r = { id: u.id, username: u.username } as AdminUserResp;
  if (u.name) r.name = u.name;
  if (u.email) r.email = u.email;
  r.is_admin = u.isAdmin;
  r.source = u.source;
  r.created_at = rfc3339(u.createdAt);
  r.active = isActive(u);
  if (u.deactivatedAt) r.deactivated_at = rfc3339(u.deactivatedAt);
  return r;
}

export type AdminTokenResp = schema.Token;

export function toAdminTokenResp(t: APIToken): AdminTokenResp {
  const r = { hash: t.hash, user_id: t.userId } as AdminTokenResp;
  if (t.name) r.name = t.name;
  r.created_at = rfc3339(t.createdAt);
  if (t.lastUsed) r.last_used = rfc3339(t.lastUsed);
  r.expires_at = t.expiresAt ? rfc3339(t.expiresAt) : null;
  r.scopes = t.scopes;
  return r;
}

export const mintTokenReq = goStruct('mintTokenReq', 'api.mintTokenReq', schema.mintTokenJson);

export type MintTokenResp = schema.MintedToken;

export function mintTokenResp(token: string, hash: string, userId: string, name: string, createdAt: string, policy: TokenPolicy): MintTokenResp {
  const r = { token, hash, user_id: userId } as MintTokenResp;
  if (name) r.name = name;
  r.created_at = createdAt;
  r.expires_at = policy.expiresAt ? rfc3339(policy.expiresAt) : null;
  r.scopes = policy.scopes;
  return r;
}

export function listUsers(event: ApiEvent): Response {
  const { store } = ctx();
  try {
    return writeJSON(200, { users: store.listUsers().map(toAdminUserResp) });
  } catch (e) {
    return serverError(event, e);
  }
}

const createUserReq = goStruct('createUserReq', 'api.createUserReq', schema.createUserJson);

/** Lowercase alnum / _ / -, 1-32 chars; folded into the id as "local:<username>". */
export const USERNAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export async function createUser(event: ApiEvent): Promise<Response> {
  const { store, maxBody } = ctx();
  const d = await decodeBody(event.request, Math.min(ONE_MIB, maxBody), createUserReq);
  if (!d.ok) return writeError(400, 'invalid json: ' + d.error);
  const req = schema.createUserJson.parse(d.value);
  const username = req.username.trim();
  if (!USERNAME_RE.test(username)) {
    return writeError(400, 'username must be 1-32 chars, lowercase alphanumeric/_/-');
  }
  // Idempotent: an existing LOCAL user comes back 200; an OAuth user with
  // that username is refused.
  try {
    const existing = store.getUserByUsername(username);
    if (existing.source !== USER_SOURCE_LOCAL) return writeError(409, 'username taken by a non-local user');
    return writeJSON(200, toAdminUserResp(existing));
  } catch (e) {
    if (!(e instanceof NotFoundError)) return serverError(event, e);
  }
  const id = LOCAL_USER_ID_PREFIX + username;
  try {
    store.createLocalUser({
      id,
      username,
      name: req.name.trim(),
      email: req.email.trim(),
      isAdmin: req.is_admin,
    });
  } catch (e) {
    return serverError(event, e);
  }
  try {
    return writeJSON(201, toAdminUserResp(store.getUser(id)));
  } catch (e) {
    return serverError(event, e);
  }
}

function userOr404(userId: string, event: ApiEvent): User | Response {
  try {
    return ctx().store.getUser(userId);
  } catch (e) {
    if (e instanceof NotFoundError) return writeError(404, 'user not found');
    return serverError(event, e);
  }
}

export function listTokens(event: ApiEvent): Response {
  const userId = event.params.user_id!;
  const u = userOr404(userId, event);
  if (u instanceof Response) return u;
  try {
    return writeJSON(200, { tokens: ctx().store.listTokens(userId).map(toAdminTokenResp) });
  } catch (e) {
    return serverError(event, e);
  }
}

export async function mintToken(event: ApiEvent): Promise<Response> {
  const { store, maxBody } = ctx();
  const u = userOr404(event.params.user_id!, event);
  if (u instanceof Response) return u;
  const idem = parseIdempotencyKey(event.request);
  if (!idem.ok) return idem.res;
  // Decode optional JSON even without Content-Length, so streaming clients can set policy.
  const d = await readAndDecodeBody(event.request, Math.min(ONE_MIB, maxBody), mintTokenReq);
  if (!d.ok && !d.eof) return writeError(400, 'invalid json: ' + d.error);
  const req = d.ok ? schema.mintTokenJson.parse(d.value) : null;
  const requestHash = idem.key !== null ? hashRequestParts([u.id, d.raw]) : '';
  return withIdempotency({
    store,
    ownerId: event.locals.identity.userId,
    route: 'POST /api/admin/users/{user_id}/tokens',
    key: idem.key,
    requestHash,
    secretResponse: { redactBody: redactMintedTokenBody },
    run: async () => {
      let name = req?.name ?? '';
      const expiry = req?.expires_at ?? undefined;
      const scopes = req?.scopes ?? undefined;
      name = name.trim();
      if (name === '') name = 'admin-minted';
      let raw: string;
      let policy: TokenPolicy;
      try {
        policy = parseTokenPolicy(expiry, scopes, app().config.tokenExpiryDays);
        const caller = event.locals.identity;
        if (caller.source === 'token' && policy.scopes.some(s => !caller.tokenScopes?.includes(s))) {
          return writeError(403, 'forbidden: token scopes cannot be expanded');
        }
        assertTokenExpiryWithinParent(policy, event.locals.identity);
        raw = newToken();
        createAPIToken(store, u.id, name, raw, policy);
      } catch (e) {
        if (e instanceof TokenPolicyError) return writeError(400, e.message);
        return serverError(event, e);
      }
      return writeJSON(201, mintTokenResp(raw, hashToken(raw), u.id, name, rfc3339(new Date()), policy), {
        'Cache-Control': 'no-store',
      });
    },
  });
}

export function revokeToken(event: ApiEvent): Response {
  try {
    ctx().store.deleteToken(event.params.hash!, event.params.user_id!);
  } catch (e) {
    if (e instanceof NotFoundError) return writeError(404, 'token not found');
    return serverError(event, e);
  }
  return status(204);
}

/** Backs deactivate/reactivate; refuses to deactivate the caller's own account. */
export function setUserActive(active: boolean) {
  return (event: ApiEvent): Response => {
    const userId = event.params.user_id!;
    if (!active && event.locals.identity.userId === userId) {
      return writeError(400, 'cannot deactivate your own account');
    }
    const { store } = ctx();
    try {
      store.setUserActive(userId, active);
    } catch (e) {
      if (e instanceof NotFoundError) return writeError(404, 'user not found');
      return serverError(event, e);
    }
    try {
      return writeJSON(200, toAdminUserResp(store.getUser(userId)));
    } catch (e) {
      return serverError(event, e);
    }
  };
}
