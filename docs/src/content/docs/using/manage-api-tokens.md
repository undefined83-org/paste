---
title: Manage API tokens
description: Create, scope and revoke the tokens that scripts and agents use.
sidebar:
  order: 7
---

Open the account menu (your avatar) and choose **API keys**, or go to `/account`.

## Create one

Under **API keys**, give the new token:

- a name you will recognise later;
- an expiry: the server default (90 days unless configured), 30 days, 1 year or Never;
- **Read only**, or **Read and write**.

Then choose **Create token**.

The token is shown once, in that dialog. Copy it then; it cannot be shown again, because
Paste stores only its SHA-256 hash.

Through the API, with a token that has the `write` scope:

```sh
curl -X POST https://paste.example/api/tokens \
  -H "Authorization: Bearer $PASTE_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"reader","expires_at":"2030-01-01T00:00:00Z","scopes":["read"]}'
```

A token cannot create a token with a scope it lacks, or one that outlives it.

## Scopes

| Scope | Allows |
|---|---|
| `read` | reading, listing, search, preview, unlocking protected pastes |
| `write` | creating, editing and deleting pastes, attachments and conversions; account changes; creating tokens |

Leaving out `scopes` gives both; `[]` gives neither. A third scope, `provision`, exists only
on tokens an admin creates with `paste-admin` for
[provisioning agent accounts](/using/provision-an-agent-account/). Such a token belongs to a
non-admin account and opens only the provisioning route.

## Revoke one

Choose the revoke button next to it on the account page. It stops working on the next request.
The **Agents** page lists each token as an agent, with its activity.

An operator can do the same for any account from the pod, for example for a token whose value
was lost or for an account nobody signs in to:

```sh
kubectl exec deploy/paste -- paste-admin list-tokens --user local:client-provisioner
kubectl exec deploy/paste -- paste-admin revoke-token --user local:client-provisioner --hash 0123abcd4567
```

`list-tokens` prints the first 12 characters of each token's hash, never the token. Names are
printed in quotes with control characters escaped, because account holders choose them.
`revoke-token` takes 8 or more characters of the hash and refuses when they match no token of
that user or more than one; `list-tokens --full-hash` prints whole hashes for that case.
Give `--user` as the account id (`local:<name>` or `<issuer>:<id>`, as `list-users` prints it)
when the username has capital letters.
