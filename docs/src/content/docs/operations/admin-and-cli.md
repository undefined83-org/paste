---
title: Admin and CLI
description: The first admin token, named admins, and the paste-admin commands.
sidebar:
  order: 6
---

The server keeps a local admin account (`local:local-admin` unless `PASTE_ADMIN_USERNAME`
says otherwise). Every start creates it if it is missing and gives it the admin role again
if it lost it.

## The first admin token

Either run the CLI where the data is:

```sh
kubectl exec deploy/paste -- paste-admin mint-token --user local:local-admin --name initial
# locally, after npm run build:
npm run admin -- mint-token --data-dir ./data --user local:local-admin --name initial
```

or set `PASTE_ADMIN_BOOTSTRAP_TOKEN` to a random value before the first start. At each start,
if the admin has no tokens, the server stores its hash as an admin token. Remove the variable
once the admin has its own token: if every admin token is later revoked, the next start would
make that value valid again.

## Named admins

Give a person or agent the admin role on their own account rather than sharing the local
admin token:

```sh
paste-admin grant-admin --user alice
paste-admin revoke-admin --user alice
```

`--user` takes a user id or a username. It takes effect on the next request. Admins can use `/api/admin/*`, open the **Moderate**
page, and read protected pastes without the password.

## Renew an agent's own token

An account with a read+write token that never expires can replace that token itself,
with no admin and no database access. `scripts/rotate-own-token.mjs` uses only `GET /api/me`,
`GET`/`POST /api/tokens` and `DELETE /api/tokens/<hash>`, over HTTPS, and follows no
redirects. Run it from a checkout (Node 22), with the current token already in the
environment:

```sh
export PASTE_URL=https://paste.example
# 1. Mint the replacement with the current token (PASTE_API_TOKEN).
node scripts/rotate-own-token.mjs mint --out rotation.json
# 2. Deliver PASTE_API_TOKEN from rotation.json to the consumer and confirm it has reloaded.
# 3. Revoke the old token with the new one, read from the same file.
node scripts/rotate-own-token.mjs retire --from rotation.json --consumer-reloaded
```

- **`mint`** first creates `--out` (mode `0600`; an existing file stops it before anything
  is minted). It then mints a token with the same name and scopes, and writes it with both
  token hashes to that file at once. Finally it checks that both tokens sign in as the same
  account, are listed for it with the same scopes and no expiry, and still work.
  - If a check fails, it revokes the new token with the current one and removes the file.
  - If that revocation also fails, the error names the new token's hash prefix. The file
    stays when it holds that live token. Revoke it with `DELETE /api/tokens/<hash>` before
    trying again.
  - If the connection drops before the mint answers, a new token may exist that the script
    never received. The error says so; revoke any token you do not recognise before
    trying again.
- **`retire`** needs `--consumer-reloaded`: only the person or job that delivered the token
  knows the consumer switched. It revokes the old token with the new one and checks that the
  old one is gone. It refuses when:
  - less than 2 minutes have passed since the mint, by the server's clock;
  - the old token was recorded as used after the mint. Paste records a use at most once a
    minute, so a missing record is not proof that the consumer switched.

  These checks cannot see a consumer that falls back to the old token between the check
  and the revocation; `--consumer-reloaded` is the caller's word that it will not.
- On success, a step prints one JSON summary with account and hash prefixes. On failure, it
  prints one fixed message and exits `1`. Neither contains a token or text from a response.
- **Tokens this cannot renew:**
  - A token that expires: Paste never lets a token mint one that outlives it.
  - A read-only, write-only or provisioning token: those cannot use these routes.

  An admin reissues these.

### Unattended renewal

`scripts/paste-token-runner.mjs` does the same renewal from a scheduler, with no person in
the loop. Each run moves one generation as far as it can and stops; the next run resumes it.

```sh
PASTE_URL=https://paste.example PASTE_API_TOKEN="$TOKEN_CUSTODY_HOLDS" \
  node scripts/paste-token-runner.mjs --state runner.json \
    --custody ./save-token --receipt ./adopted [--min-age-days 30] [--force]
```

- **`--state`** keeps only the phase, the generation number, token hashes and server times,
  never a token. It is replaced atomically and its directory is synced. A file that does not
  parse stops the run (`state_corrupt`) and its bytes are kept next to it as
  `runner.json.corrupt-<ms>`. A lock next to it stops a second run from starting while one
  is running (`locked`).
- **`--custody`** is a program that gets `{"generation":N,"PASTE_API_TOKEN":"…"}` on stdin. It
  exits `0` once its compare-and-swap write is durable, and `10` when the compare-and-swap
  was verifiably rejected. Any other exit, or no exit within 60 seconds, is an unknown result.
  The run fails with `custody_rejected` or `custody_unknown` and the generation stays in
  progress. Nothing is revoked or minted again on that answer alone: the token the **next**
  run is given decides. With the new token, custody took it. With the
  previous token, custody did not: 2 minutes after the delivery started
  (`awaiting_custody` until then) the new token is revoked (`custody_rolled_back`), and a
  later run mints generation N again without waiting for `--min-age-days`. So:
  - the scheduler must always pass the token custody holds at that moment;
  - custody must never commit a delivery more than 60 seconds after it started, even if
    the runner died meanwhile. After 60 seconds the runner kills the program's whole
    process group.
- **`--receipt`** is a program that gets `{"generation":N}` on stdin and exits `0` once the
  token's recipient runs on generation N.
- Both programs run with only `PATH` in their environment, never this run's token, and their
  output is ignored.
- A run with the token custody holds:
  1. With nothing in progress, it does nothing until the token is `--min-age-days` old
     (counted from the last retirement, or the token's creation). It then records
     generation N as in progress with the server's time and a random attempt id, mints a
     token labelled `<name> g<N>.<attempt>`, checks both tokens as `mint` does, records the
     new token's hash, and hands the token to custody.
  2. If a run stopped after asking for a token and never recorded the answer, the next runs
     wait 2 minutes (`awaiting_reconcile`), longer than any request may take. Then they revoke
     the tokens with that attempt's label and mint N again with a new attempt. No other token
     is touched.
  3. Once custody holds generation N, runs with the old token only report
     `awaiting_candidate`. Each run with the new one asks `--receipt`, then reads the token
     list. It revokes the old token, checks that it is gone, and records N as done, when:
     - 2 minutes have passed since the mint, by the server's clock;
     - the old token has not been recorded as used for 2 minutes. Paste records a use at
       most once a minute, so this is a signal, not a proof.

     It also revokes a token labelled `<name> g<N>.<attempt>` for any attempt id the state
     file recorded for N: a mint request that arrived after its run gave up on it. A token
     whose label only looks like one, such as another installation's on the same account, is
     left alone. A state file holds at most 32 attempt ids per generation; past that, a run
     fails with `too_many_attempts`.
- It prints one line, `{"generation":N,"status":"…"}`, and exits `0` for `not_due`,
  `awaiting_reconcile`, `custodied`, `awaiting_custody`, `custody_rolled_back`, `awaiting_candidate`,
  `awaiting_adoption`, `awaiting_overlap`, `previous_still_used` and `retired`. On failure it
  prints `{"generation":N,"status":"failed","error":"<code>"}` and exits `1`; the next run
  resumes. N is the generation recorded in `--state`, and is left out when the file cannot be
  read. No line
  contains a token, a hash or an account name.
- Paste's request log writes `<hash>` in place of a token hash in `/api/tokens/<hash>`.

## paste-admin commands

| Command | Does |
|---|---|
| `bootstrap-admin` | make sure the local admin exists |
| `mint-token` | create a token for a user (`--expires-at`, `--scopes`); prints it once. `--scopes provision` makes a [provisioning token](/using/provision-an-agent-account/), which only this command can issue, and only for a non-admin account |
| `list-tokens` | list one user's tokens (`--user`): the start of each hash, name, scopes, expiry, creation and last use. It never prints a token; names are printed quoted, with control characters escaped. `--full-hash` prints whole hashes |
| `revoke-token` | delete one token of a user (`--user`, `--hash` with 8 or more characters of the hash from `list-tokens`); it refuses when they match none or several, and the token stops working on the next request |
| `list-users` | list users, active or not |
| `deactivate-user`, `reactivate-user` | stop or restore a user's access; pastes are kept |
| `grant-admin`, `revoke-admin` | change the admin role; an account created by a provisioning token cannot be granted it |
| `relink-user` | move an old account's pastes and tokens to the one the person signs in as now; dry run unless `--apply` |
| `adopt-user` | mark an old account as a verified GitLab identity |
| `migrate-objects` | move bytes to the bucket ([Object storage](/operations/object-storage/)) |
| `continuous-protection` | report whether every row and new write uses the bucket |
| `apply-default-expiry` | give permanent pastes an expiry; dry run by default |
| `revert-token-policy`, `revert-conversions` | undo a schema change before running an older image. `revert-token-policy` deletes every provisioning token and prints how many |

Commands take `--data-dir` (or `DATA_DIR`). They log to stderr; stdout carries their output.
