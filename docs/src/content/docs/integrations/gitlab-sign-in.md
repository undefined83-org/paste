---
title: GitLab and Zitadel sign-in
description: Sign people in with GitLab OAuth or Zitadel, and limit who may sign in.
sidebar:
  order: 2
---

People sign in with GitLab (OAuth 2.0 with PKCE) from `/auth/login`, which also links to public
pastes and the public documentation. Without OAuth settings the server runs in
open mode, with no sign-in at all, which is only for local development. When GitLab sign-in is
enabled, `/openmode` returns 404.

## Set it up

1. In GitLab, create an application (**User settings → Applications**, or an instance or
   group application):
   - Redirect URI: `<PUBLIC_URL>/auth/callback`, for example
     `https://paste.example/auth/callback`.
   - Confidential: yes. Scope: `read_user`.
2. Give the server its ID and secret, and its public URL:

   ```sh
   GITLAB_URL=https://gitlab.example
   GITLAB_CLIENT_ID=...
   GITLAB_CLIENT_SECRET=...
   PUBLIC_URL=https://paste.example
   SESSION_SECRET=...            # at least 32 bytes
   ```

3. Optionally limit sign-in to some GitLab usernames: `ALLOWED_USERS=alice,bob`.

Start the server: the log line `oauth_enabled` names the GitLab URL and redirect.

## Add Zitadel beside GitLab

Zitadel sign-in opens accounts that people already have through GitLab. It never creates an
account and never matches people by name or email address.

1. In Zitadel, create a web client that uses the authorization code flow with PKCE and a client
   secret. Its redirect URI is `<PUBLIC_URL>/auth/zitadel/callback`.
2. Set all four settings. With only some of them, the server does not start:

   ```sh
   ZITADEL_ISSUER=https://zitadel.example.com   # the origin only
   ZITADEL_CLIENT_ID=...
   ZITADEL_CLIENT_SECRET=...
   ZITADEL_USERS=371000000000000001=34          # Zitadel user ID = GitLab user ID
   ```

The sign-in page then also shows **Continue with U83 SSO**, and the log line `zitadel_enabled`
gives the issuer and the number of people listed. Anyone not in `ZITADEL_USERS` gets a 403, and
so does a listed person who has never signed in to Paste with GitLab. Remove the four settings
to turn it off.

## Turn GitLab sign-in off

Set `GITLAB_SIGN_IN=false` once Zitadel sign-in works. The sign-in page then shows only **Continue
with U83 SSO**, `/auth/start` leads to Zitadel, and `/auth/callback` returns 404. Existing sessions
keep working. Keep `GITLAB_CLIENT_ID` and `GITLAB_CLIENT_SECRET`: the server still needs them. To
switch back, remove `GITLAB_SIGN_IN` and restart. Without the Zitadel settings the server does not
start with `GITLAB_SIGN_IN=false`, so nobody is locked out.

## Let agents sign in to the web pages

An agent can open Paste's pages in a browser as itself, with its own Zitadel machine user. This
needs the Zitadel settings above and two more:

```sh
ZITADEL_PROJECT_ID=371000000000000009               # the tokens' audience
ZITADEL_AGENTS=371000000000000002=local:docs-agent  # machine user ID = Paste user ID
```

The Paste account must already exist, be active and not be an administrator. The machine user
needs the project role `user` and JWT access tokens. The agent then swaps its token for a cookie:

```sh
curl -i -X POST -H "Authorization: Bearer $ZITADEL_TOKEN" \
  https://paste.example.com/auth/zitadel/agent-session
```

The answer is a 204 with the usual `paste_session` cookie. That session ends after 15 minutes,
however active it is. For the API and MCP, agents keep using their Paste tokens.

## Generic OpenID Connect (self-hosted SSO)

Self-hosted deployments can use any OpenID Connect provider (Authelia, Authentik, Keycloak, Zitadel,
Okta, Entra) without GitLab. Register the redirect URI `<PUBLIC_URL>/auth/oidc/callback` and set:

```sh
OIDC_ISSUER=https://auth.example.com
OIDC_CLIENT_ID=...
OIDC_CLIENT_SECRET=...
OIDC_AUTHORIZATION_URL=https://auth.example.com/authorize
OIDC_TOKEN_URL=https://auth.example.com/token
OIDC_JWKS_URL=https://auth.example.com/jwks
# Optional: restrict to specific sub, username, or email values
OIDC_ALLOWED_USERS=alice@example.com,bob
```

All six endpoint/client settings must be set together (all HTTPS). Accounts are keyed by
`(issuer host, sub)`. Without `OIDC_*` or `GITLAB_*`, Paste accepts API/MCP requests with bearer
tokens created from `PASTE_ADMIN_BOOTSTRAP_TOKEN` or `paste-admin`.

## Sessions

A sign-in creates a server-side session that lasts 30 days in the `paste_session` cookie.
Signing out revokes it. Changing `SESSION_SECRET` signs everyone out and ends every
password unlock.

Browser form posts must come from Paste's own origin; requests with a bearer token are not
affected.
