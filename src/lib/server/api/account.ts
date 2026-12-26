// Self-service account routes (Go: internal/api/account.go): the caller's
// OWN API tokens and display name. Each handler fails closed with 401 when
// there is no authenticated identity (covers dev open mode).
//   GET /api/tokens, POST /api/tokens, DELETE /api/tokens/{hash}, PATCH /api/me
import { serverError } from './errors';
import { authenticated, type Identity } from '#lib/server/auth/identity.ts';
import { app } from '../app';
import { parseTokenPolicy, assertTokenExpiryWithinParent, TokenPolicyError, type TokenPolicy } from '../auth/token-policy';
import { createAPIToken, hashToken } from '#lib/server/auth/token.ts';
import { newToken } from '#lib/server/id.ts';
import { NotFoundError } from '#lib/server/storage/index.ts';
import { ctx, type ApiEvent } from './api';
import { toAdminTokenResp, mintTokenReq, type MintTokenResp, mintTokenResp } from './admin';
import { decodeBody, readAndDecodeBody, rfc3339, status, writeError, writeJSON, goStruct } from './http';
import { hashRequestParts, parseIdempotencyKey, redactMintedTokenBody, withIdempotency } from './idempotency';
import { updateMeJson } from '#lib/api/paste-schema.ts';
import { mintTokenJson } from '#lib/api/account-schema.ts';
import { meResp } from './view';

const ONE_MIB = 1 << 20;

/** Go requireSelf: the caller's identity, or a 401 Response. */
export function requireSelf(event: ApiEvent): Identity | Response {
  const id = event.locals.identity;
  if (!authenticated(id)) {
    return writeError(401, 'unauthorized', { 'WWW-Authenticate': 'Bearer realm="paste", error="invalid_token"' });
  }
  return id;
}

export function listSelfTokens(event: ApiEvent): Response {
  const caller = requireSelf(event);
  if (caller instanceof Response) return caller;
  const { store } = ctx();
  try {
    return writeJSON(200, { tokens: store.listTokens(caller.userId).map(toAdminTokenResp) });
  } catch (e) {
    return serverError(event, e);
  }
}

export async function mintSelfToken(event: ApiEvent): Promise<Response> {
  const caller = requireSelf(event);
  if (caller instanceof Response) return caller;
  const idem = parseIdempotencyKey(event.request);
  if (!idem.ok) return idem.res;
  const { store, maxBody } = ctx();
  // Optional body, but when present it must be valid; EOF = empty body.
  const d = await readAndDecodeBody(event.request, Math.min(ONE_MIB, maxBody), mintTokenReq);
  if (!d.ok && !d.eof) return writeError(400, 'invalid json: ' + d.error);
  const req = d.ok ? mintTokenJson.parse(d.value) : null;
  const requestHash = idem.key !== null ? hashRequestParts([caller.userId, d.raw]) : '';
  return withIdempotency({
    store,
    ownerId: caller.userId,
    route: 'POST /api/tokens',
    key: idem.key,
    requestHash,
    secretResponse: { redactBody: redactMintedTokenBody },
    run: async () => {
      let name = req ? req.name.trim() : '';
      if (name === '') name = 'account';
      let raw: string;
      let policy: TokenPolicy;
      try {
        policy = parseTokenPolicy(req?.expires_at ?? undefined, req?.scopes ?? undefined, app().config.tokenExpiryDays);
        if (caller.source === 'token' && policy.scopes.some(s => !caller.tokenScopes?.includes(s))) {
          return writeError(403, 'forbidden: token scopes cannot be expanded');
        }
        assertTokenExpiryWithinParent(policy, caller);
        raw = newToken();
        createAPIToken(store, caller.userId, name, raw, policy);
      } catch (e) {
        if (e instanceof TokenPolicyError) return writeError(400, e.message);
        return serverError(event, e);
      }
      const resp: MintTokenResp = mintTokenResp(raw, hashToken(raw), caller.userId, name, rfc3339(new Date()), policy);
      return writeJSON(201, resp, { 'Cache-Control': 'no-store' });
    },
  });
}

export function revokeSelfToken(event: ApiEvent): Response {
  const caller = requireSelf(event);
  if (caller instanceof Response) return caller;
  const { store } = ctx();
  // deleteToken is scoped by (hash, userId): another user's hash is a clean 404.
  try {
    store.deleteToken(event.params.hash!, caller.userId);
  } catch (e) {
    if (e instanceof NotFoundError) return writeError(404, 'token not found');
    return serverError(event, e);
  }
  return status(204);
}

const updateSelfReq = goStruct('updateSelfReq', 'api.updateSelfReq', updateMeJson);

export async function updateSelf(event: ApiEvent): Promise<Response> {
  const caller = requireSelf(event);
  if (caller instanceof Response) return caller;
  const { store, maxBody } = ctx();
  const d = await decodeBody(event.request, Math.min(ONE_MIB, maxBody), updateSelfReq);
  if (!d.ok) return writeError(400, 'invalid json: ' + d.error);
  const name = updateMeJson.parse(d.value).name.trim();
  if (name === '') return writeError(400, 'name required');
  if (Buffer.byteLength(name, 'utf8') > 120) return writeError(400, 'name too long (max 120)');
  try {
    store.updateUserName(caller.userId, name);
  } catch (e) {
    if (e instanceof NotFoundError) return writeError(404, 'user not found');
    return serverError(event, e);
  }
  // Re-read so the response reflects the stored row.
  try {
    return writeJSON(200, meResp(store.getUser(caller.userId)));
  } catch (e) {
    return serverError(event, e);
  }
}
