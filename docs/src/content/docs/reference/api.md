---
title: REST API
description: Every REST endpoint, its authentication and its answers.
sidebar:
  order: 1
---

Base URL: `https://paste.example`. With sign-in configured, endpoints marked
**token** need `Authorization: Bearer <token>` (or a browser session). A token needs `read`
for reads (`GET`, `HEAD`) and for `POST /api/preview`, and `write` for changes, so a script
that creates a paste and then reads it back needs both. API errors are JSON, `{"error": "…"}`;
500 and 503 answers add a `request_id`. The content routes (`/{id}/raw`, `/dl`, `/files/…`)
refuse a password in plain text.

## OpenAPI description

[`openapi.json`](https://github.com/undefined83-org/paste/-/blob/main/openapi.json) in the
repository describes every HTTP route the server answers: the `/api/` routes (pastes, files,
search, conversions, tokens, accounts, provisioning and admin), the raw and download links, live
pages, `/mcp` and its OAuth discovery document, sign-in, and the health checks. It is generated
from the server's own schemas, and a merge request that would break a caller of a described
route fails CI, so it is safe to generate a client from it. Routes outside `/api/` may answer
errors as plain text instead of `{"error": "..."}`.

## Pastes

| Method and path | Auth | Does |
|---|---|---|
| `POST /api/pastes` | token | create from JSON, `text/plain` or multipart |
| `POST /api/uploads` | token | create, multipart only |
| `GET /api/pastes` | token | list your pastes; `?scope=public` for the public feed |
| `GET /api/pastes/{id}` | token* | metadata |
| `PATCH /api/pastes/{id}` | token, owner | change content, filename, language, visibility, expiry, password, `live` |
| `DELETE /api/pastes/{id}` | token, owner† | delete with its attachments |
| `GET /api/pastes/{id}/rendered` | public* | the Markdown rendering |
| `GET /api/search?q=…` | token | deprecated; owner-only filename and ID metadata filter (no body search) |
| `HEAD /api/slug/{slug}` | token | 200 free, 400 invalid, 409 taken |
| `POST /api/preview` | token | render Markdown as the view page would |

\* These routes also apply the paste's visibility and password: a private paste is a 404 to
anyone but its owner, and a protected one needs `X-Paste-Password`, an unlock cookie from the
browser, or the owner's or an admin's identity.

† A paste with no owner (made in open mode) can be deleted by anyone who can open it.

### Create fields

JSON body or multipart fields. A `text/plain` body takes `filename`, `language`, `visibility`,
`slug`, `expires_in` and `generate_password` as query parameters and the password in
`X-Paste-Password`; `type`, `live` and `convert` don't apply to it.

| Field | Meaning |
|---|---|
| `content` | the text (JSON or multipart); multipart can send a `file` part instead |
| `type` | `text` (default for JSON) |
| `filename`, `language` | name and syntax hint; they decide Markdown rendering |
| `visibility` | `public`, `unlisted` (default) or `private` |
| `slug` | a custom slug instead of the random ID |
| `expires_in` | `1h`, `1d`, `7d`, `30d`, `90d`, any positive duration such as `30m` or `1h30m`, or `permanent` (also `never`, `0`); default `90d` |
| `password` / `generate_password` | protect it; a generated passphrase comes back once as `password` |
| `live` | run a complete HTML document as a page (`live=on` in multipart) |
| `convert` | multipart `convert=h264`: queue an H.264 copy if the file is a video; skipped without an error otherwise |
| `max_views` | optional integer `1`–`100`; deletes the paste permanently after that many views (`1` = burn after reading) |
| `encrypted` | boolean (`text` pastes only); stores an opaque browser AES-256-GCM envelope, skips secret redaction and server Markdown rendering, and forces `noindex` |

Answers include `id`, `url`, `protected`, `live_status`, optional `max_views` and
`views_remaining` (when a view limit is set), optional `encrypted` (when browser-encrypted), and,
for single video pastes, `media` (codec facts).

When `max_views` is set, `GET /api/pastes/{id}`, `GET /{id}/raw`, and `GET /{id}/dl` each consume
one view atomically and delete the paste and its objects after reading the final view (`HEAD` never
consumes a view). On `GET /{id}`, browsers see a bot-safe confirmation gate that only consumes a
view on `POST /{id}?/reveal`.

## Attachments

| Method and path | Auth | Does |
|---|---|---|
| `GET /api/pastes/{id}/files` | token | list attachments |
| `POST /api/pastes/{id}/files` | token, owner | add one: multipart `file`, optional `name` |
| `DELETE /api/pastes/{id}/files/{name}` | token, owner | remove one |

## Content

| Path | Gives |
|---|---|
| `GET /{id}` | the page (HTML) |
| `GET /{id}/raw` | the bytes; `Range` supported |
| `GET /{id}/dl` | the bytes as a download |
| `GET /{id}/files/{name}`, `…/raw`, `…/dl` | an attachment; `Range` and `If-Range` supported |
| `GET /{id}/page` | the sandboxed live page |

## Conversions

| Method and path | Auth | Does |
|---|---|---|
| `GET /api/convert/formats` | public | what this server can convert, with limits |
| `POST /api/pastes/{id}/convert` | token, owner | `{"source": "", "to": "mp3"}` queues a job (202); `{"name": "…"}` queues an H.264 copy |
| `GET /api/pastes/{id}/convert` | token, owner | the paste's conversions and jobs |
| `GET /api/convert/jobs/{jobId}` | token, job owner | state, position, progress, output |
| `DELETE /api/convert/jobs/{jobId}` | token, job owner | cancel; 200 if already cancelled, 409 if it finished or failed |
| `GET /api/convert/queue` | token | the server's queue: running, waiting, ended in the last 10 minutes |

Refusals: 413 over a limit, 415 pair not offered, 429 with 10 of your jobs waiting or running, 503 when no
worker is running, 507 when the server lacks memory for the video.

## Tokens and account

| Method and path | Auth | Does |
|---|---|---|
| `GET /api/tokens` | token | list your tokens (never the raw value) |
| `POST /api/tokens` | token | create one: `name`, `expires_at` (RFC 3339 or `never`), `scopes` |
| `DELETE /api/tokens/{hash}` | token | revoke one |
| `GET /api/me` | public | who the request is signed in as |
| `PATCH /api/me` | token | change your display name |

## Admin

These need an admin, by token or signed-in browser session, even in open mode: 401 when not
signed in, 403 for a non-admin.

| Method and path | Does |
|---|---|
| `GET /api/admin/users` | list users |
| `POST /api/admin/users` | create a local user; idempotent on `username`, 409 if a GitLab user has it |
| `POST /api/admin/users/{user_id}/deactivate`, `…/reactivate` | stop or restore access |
| `GET /api/admin/users/{user_id}/tokens` | list a user's tokens |
| `POST /api/admin/users/{user_id}/tokens` | create a token; the raw value is returned once |
| `DELETE /api/admin/users/{user_id}/tokens/{hash}` | revoke a token |

## Provisioning

For an automation that creates agent accounts without being an admin
([Provision an agent account](/using/provision-an-agent-account/)). It needs a bearer token
whose scope is `provision`, even in open mode: 401 without a token, 403 for any other token,
an admin's included, and 403 for a provisioning token whose account is an admin. A
provisioning token opens nothing else: every other route, pages and `/mcp` included, refuses
it with 403. Answers given before a token is read stay as they are for everyone: static
files, a trailing-slash redirect and 405 for a wrong method.

| Method and path | Does |
|---|---|
| `POST /api/provision/agents` | create a non-admin local account and its token, or replace that token; the raw value is returned once |

Request body: `username` (1-32 characters, lowercase letters, digits, `_`, `-`, starting with
a letter or digit; surrounding spaces are dropped), optional
`name`, optional `expires_at` (RFC 3339 or `"never"`, the default; kept in whole seconds).

Answer, 201 for a new account and 200 for one the token's account created before. The account
and its token are written together, so a failed call leaves neither:

```json
{
  "user_id": "local:na-report-bot",
  "username": "na-report-bot",
  "created": true,
  "token": "…",
  "hash": "…",
  "name": "provisioned",
  "created_at": "2026-12-06T09:00:00Z",
  "expires_at": null,
  "scopes": ["read", "write"]
}
```

| Status | When |
|---|---|
| 400 | bad JSON, username or `expires_at`, or an expiry later than the provisioning token's own |
| 401 | the provisioning token was revoked or expired, or its account was deactivated or made an admin, while the request was being read; nothing is written |
| 403 | the token's account is an admin |
| 409 | the username belongs to an account this provisioner account did not create, or to one that is deactivated |

## Health and discovery

`GET /healthz`, `GET /readyz` ([Monitoring](/operations/monitoring/)),
`GET /.well-known/oauth-protected-resource`, `GET /robots.txt`, and `GET /llms.txt` are public.

## Idempotency

Six create and conversion routes accept an optional `Idempotency-Key` header matching
`^[A-Za-z0-9_-]{1,128}$`:

- `POST /api/pastes`
- `POST /api/uploads`
- `POST /api/pastes/{id}/files`
- `POST /api/pastes/{id}/convert`
- `POST /api/tokens`
- `POST /api/admin/users/{user_id}/tokens`

Keys are scoped per caller and route and retained for 24 hours.

| Status | When |
|---|---|
| `201` / `202` | first call succeeds, or a sequential retry on `pastes`, `uploads`, `files`, or `convert` replays the original response (including `X-Paste-Redactions` when secret redaction ran) without creating a duplicate paste, attachment, or conversion job |
| `400` | `Idempotency-Key` is empty or does not match `^[A-Za-z0-9_-]{1,128}$` |
| `409` | an earlier request with the same key is still in flight, or a key was already used to mint a token on `POST /api/tokens` or `POST /api/admin/users/{user_id}/tokens` (raw token secrets are never stored for replay, and no duplicate token is minted) |
| `422` | the same key was sent again with a different request body, query, or target resource |

If the first request fails before committing (4xx/5xx), the in-flight claim is released so the client
can retry cleanly.
