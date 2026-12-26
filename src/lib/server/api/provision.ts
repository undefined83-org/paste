// Agent provisioning for an automation that must not be an admin (ao-next#1047):
//   POST /api/provision/agents
// The 'provision' gate (src/lib/server/gate.ts, pipeline.ts) admits only a bearer token
// whose scope is `provision`, held by a non-admin account. That token can create non-admin
// local accounts and hold one token for each account its own account created. It cannot
// read or write a paste, open a page, list users, or mint a token for another account.
import { serverError } from './errors';
import { USERNAME_RE } from './admin';
import { assertTokenExpiryWithinParent, parseTokenPolicy, TokenPolicyError, type TokenPolicy } from '../auth/token-policy';
import { hashToken } from '#lib/server/auth/token.ts';
import { newToken } from '#lib/server/id.ts';
import { ctx, type ApiEvent } from './api';
import { decodeBody, goStruct, rfc3339, writeError, writeJSON } from './http';
import { provisionAgentJson, type ProvisionedAgent } from '#lib/api/account-schema.ts';

const ONE_MIB = 1 << 20;

/** The one token this route keeps per account; a repeated call replaces it. */
export const PROVISIONED_TOKEN_NAME = 'provisioned';

const provisionAgentReq = goStruct('provisionAgentReq', 'api.provisionAgentReq', provisionAgentJson);

export type ProvisionAgentResp = ProvisionedAgent;

export async function provisionAgent(event: ApiEvent): Promise<Response> {
  const { store, maxBody } = ctx();
  const caller = event.locals.identity;
  const d = await decodeBody(event.request, Math.min(ONE_MIB, maxBody), provisionAgentReq);
  if (!d.ok) return writeError(400, 'invalid json: ' + d.error);
  const req = provisionAgentJson.parse(d.value);
  const username = req.username.trim();
  if (!USERNAME_RE.test(username)) return writeError(400, 'username must be 1-32 chars, lowercase alphanumeric/_/-');

  let policy: TokenPolicy;
  try {
    // An agent's token lives in a secret store and is replaced by calling again, so it does
    // not expire unless asked to. It never outlives the provisioning token.
    policy = parseTokenPolicy(req.expires_at ?? 'never', ['read', 'write']);
    assertTokenExpiryWithinParent(policy, caller);
  } catch (e) {
    if (e instanceof TokenPolicyError) return writeError(400, e.message);
    return serverError(event, e);
  }

  const raw = newToken();
  let result: ReturnType<typeof store.provisionAccount>;
  try {
    result = store.provisionAccount(caller.userId, username, req.name.trim(), hashToken(raw), PROVISIONED_TOKEN_NAME, policy);
  } catch (e) {
    return serverError(event, e);
  }
  // One answer for a person's account, an admin's and another provisioner's, so this
  // credential cannot tell them apart. Ownership belongs to the provisioner account:
  // every provisioning token of that account manages the accounts it created.
  if (result.outcome === 'revoked') return writeError(401, 'unauthorized');
  if (result.outcome === 'taken') return writeError(409, 'username is taken by an account this provisioner did not create');
  if (result.outcome === 'deactivated') return writeError(409, 'account is deactivated');
  const created = result.outcome === 'created';
  const resp: ProvisionAgentResp = {
    user_id: result.userId,
    username,
    created,
    token: raw,
    hash: hashToken(raw),
    name: PROVISIONED_TOKEN_NAME,
    created_at: rfc3339(new Date()),
    expires_at: policy.expiresAt ? rfc3339(policy.expiresAt) : null,
    scopes: policy.scopes,
  };
  return writeJSON(created ? 201 : 200, resp, { 'Cache-Control': 'no-store' });
}
