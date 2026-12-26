---
title: Provision an agent account
description: Create a separate local account and token for an agent, by an automation or as an admin.
sidebar:
  order: 8
---

An agent gets its own account, so its pastes and token are separate from any person's. There
are two ways to create one.

## From an automation

An automation that sets up agents uses a provisioning token. That token does one thing: it
creates agent accounts and holds one token for each account its provisioner account created.
It cannot read or write a paste, open a page, use MCP, list users, or touch an account made
any other way: every other route refuses it with 403.

An admin creates the token once, on the server
([Admin and CLI](/operations/admin-and-cli/)):

```sh
paste-admin mint-token --user <provisioner account> --name provisioning \
  --scopes provision --expires-at never
```

Use a separate non-admin local account as the provisioner: the command refuses an admin
account, and a provisioning token stops working if its account becomes an admin. Accounts are
owned by the provisioner account, so every provisioning token of that account can rotate the
agents any of them created. The automation then makes one call for each agent:

```sh
PROVISION=...                               # the provisioning token
BASE=https://paste.example

curl -X POST $BASE/api/provision/agents \
  -H "Authorization: Bearer $PROVISION" -H "Content-Type: application/json" \
  -d '{"username":"na-report-bot","name":"Report Bot"}'
```

The answer holds the agent's `token`, once, with `read` and `write` scope and no expiry
unless `expires_at` is sent. Store it and follow [Connect an agent](/using/connect-an-agent/).

A username is 1 to 32 characters: lowercase letters, digits, `_` and `-`, starting with a
letter or digit. Spaces around it are dropped.

Calling again with the same username replaces the agent's token: the old one stops working
and the answer holds the new one. Use this to retry a call whose answer was lost, and to
rotate a token. The replaced token is every token of the account named `provisioned`; tokens
with another name, added by an admin, are left alone.

A username that belongs to a person, an admin, a deactivated account or an account made any
other way is refused with 409. Deactivating an agent's account stays an admin action, and
an account created this way cannot be made an admin. A username given to an agent is reserved
like any local account's: a person with the same GitLab username cannot sign in until an admin
frees it, so give agents a prefix no person has, such as `na-`. The
fields and status codes are in the [API reference](/reference/api/#provisioning).

## As an admin

This needs an admin's token or signed-in browser session; see
[Admin and CLI](/operations/admin-and-cli/) for getting the first one.

```sh
ADMIN=...                                   # an admin's API token
BASE=https://paste.example

# 1. Create the account. Rerunning with the same username returns the same account.
curl -X POST $BASE/api/admin/users \
  -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  -d '{"username":"report-bot","name":"Report Bot"}'

# 2. Create its token. The raw token is in the answer, once.
curl -X POST $BASE/api/admin/users/local:report-bot/tokens \
  -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  -d '{"name":"report-bot-2026-12","scopes":["read","write"]}'
```

Give the agent the token and follow [Connect an agent](/using/connect-an-agent/). A username
that already belongs to a GitLab user is refused with 409.
