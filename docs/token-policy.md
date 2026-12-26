# API token policy

`api_tokens.expires_at` is a nullable SQLite INTEGER, Unix seconds, like the
other timestamps in this app. NULL means never. `api_tokens.scopes` is TEXT
containing a JSON array of `read` and `write`, with a NOT NULL default of
`["read","write"]`. Existing rows receive NULL and both scopes. Every minting
path, including bootstrap, applies the configurable 90-day default to new rows.
Only hashes are stored, and a lookup rejects expiry at or before the current
time before touching `last_used`. Expired-token authentication cannot fall
back to a browser session.

## Authorization

The route table and `routeScope` in `src/lib/server/gate.ts` remain the central
rules for REST and browser routes. `token-route-gate.ts` supplements the
existing authentication gates with scope checks. For object operations it
checks visibility before denying a scope. Handlers also check visibility
before ownership. Private and missing objects use the same response body
and headers. Admin grants do not bypass token scopes or paste ownership.
Read scope and write scope are independent.
Tokens minted by bearer credentials cannot outlive the parent credential. A
child with a later expiry, including a permanent child of an expiring parent,
is rejected with 400 on account and admin REST minting and browser form minting.
There is no MCP token-minting tool. Browser creation posts to the named
`/account?/createToken` action and reveals the returned token in the original
account dialog. The old `/account/tokens` POST forwards to that action with 307
and does not mint a token itself. Sessions and anonymous open mode
keep their existing permissions. A bearer credential in open mode is still
validated and restricted. Public health and OAuth discovery routes are unchanged.

The following routes require write scope for bearer credentials:

| Method | Route |
|---|---|
| POST | `/api/pastes` |
| POST | `/api/uploads` |
| PATCH, DELETE | `/api/pastes/{id}` |
| POST | `/api/pastes/{id}/files` |
| DELETE | `/api/pastes/{id}/files/{name}` |
| POST | `/api/pastes/{id}/convert` |
| DELETE | `/api/convert/jobs/{job_id}` |
| POST | `/api/tokens` |
| DELETE | `/api/tokens/{hash}` |
| PATCH | `/api/me` |
| POST | `/api/admin/users` |
| POST | `/api/admin/users/{user_id}/tokens` |
| DELETE | `/api/admin/users/{user_id}/tokens/{hash}` |
| POST | `/api/admin/users/{user_id}/deactivate` |
| POST | `/api/admin/users/{user_id}/reactivate` |
| POST | `/{id}/edit`, `/{id}/delete` |
| POST | `/account`, `/account/profile`, `/account/tokens`, `/account/tokens/{hash}/delete` |

`POST /api/preview` and `POST /{id}/unlock` require read scope. Logout acts on
the browser session and retains its existing gate. `/api/uploads` keeps its
existing multipart boundary error for full-access tokens, as required by the
conformance contract; a read-only token is denied before multipart parsing.

MCP checks scope for each `tools/call`, including batched calls and notifications.
Write tools are `upload_text`, `upload_image`, `upload_video`, `upload_file`,
`delete_paste`, `update_paste`, `add_attachment`, `delete_attachment`, `convert`
and `convert_cancel`. Read tools are `get_paste`, `list_pastes`, `list_attachments`
and `convert_status`. Missing scopes use MCP's normal `isError` tool result, while
expired credentials receive HTTP 401 before RPC parsing. The MCP tools-list
goldens gained `convert`, `convert_status` and `convert_cancel` (paste#37). Four REST token metadata goldens add expiry/scopes;
creation goldens also include `Cache-Control: no-store`.

## Migration and revert

Earlier schema changes used idempotent additive migrations without executable
down migrations. This change adds the pair `tokenPolicyUp` / `tokenPolicyDown`
in `src/lib/server/storage/token-migration.ts`. Both run in SQLite transactions
and are idempotent. `Store.open` runs the forward migration. The down migration
drops only these two columns, preserving every token hash, user, name, creation
time, last-use timestamp, index and foreign key. Its up/down/up round-trip test
also verifies that user deletion still cascades to tokens.

To downgrade, stop the application and back up its database, then run the
current build's CLI before installing the older application:

```sh
node build/scripts/admin.js revert-token-policy --data-dir ./data
```

Older code also ignores the added columns, so leaving them in place is possible.
An older application cannot enforce expiry or scopes. Reverting removes those
restrictions permanently; a later upgrade restores the default NULL expiry and
full scopes for remaining rows. To retain restrictions across a downgrade and
upgrade, restore them from the database backup before starting the new app.
Starting the current app after revert reapplies the forward migration.

## Provision scope (ao-next#1047)

`["provision"]` is a third stored value, written only by `paste-admin mint-token
--scopes provision` and never combined with `read` or `write`. It opens
`POST /api/provision/agents` (gate `provision` in `gate.ts`) and no other route;
the REST and browser minting paths refuse it. The lockout is in `gate()` in
`pipeline.ts`: a bearer with this scope gets 403 on every path whose gate is not
`provision`, including pages, `__data.json`, `/mcp` and unknown paths. The scope
is given only to a non-admin account, and `requireProvision` refuses it when the
account is an admin. That route sets `users.provisioned_by` (nullable TEXT, the
provisioner's user id) on accounts it creates and only replaces the tokens named
`provisioned` of such accounts; `store.provisionAccount` does the lookup, the
account and the token in one transaction, after checking again that the
provisioner is active, not an admin and still holds a live provisioning token
(401 otherwise: the gate admitted the request before its body was read).
Ownership is per provisioner account,
not per token. `setUserAdmin` refuses to promote an account with
`provisioned_by` set.

Rollback: a release before this one ignores `provisioned_by` and refuses a
`["provision"]` token as invalid (401), so provisioning stops and nothing else
changes; listing that account's tokens in the older admin API fails until the
token is revoked or the release is restored. `revert-token-policy` deletes every
row whose scopes name `provision`, as written or once decoded, before it drops
the column, and prints the count, so no provisioning token becomes an ordinary
full-scope token; mint a new one after upgrading again. The older release does
not know `provisioned_by`, so its `grant-admin` would promote an agent account:
do not run it on one while rolled back.

## Verification

`auth/token-policy.test.ts` covers policy/config parsing and independent scope
grants. `storage/token-migration.test.ts` verifies the schema round-trip.
`auth/token-enforcement.test.ts` inventories every mutating route and every MCP
tool against the live route/tool tables. It checks all write denials, legacy
access, expiry/unknown equivalence, open mode, raw reads, scope escalation and
private/missing response bytes using synthetic data through the real pipeline.
CLI and browser tests cover minting inputs and one-time token display.
