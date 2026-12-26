---
title: Configuration
description: How to configure Paste and which settings matter first.
sidebar:
  order: 2
---

Paste reads only environment variables. Every variable, with its default, is in the
[Configuration reference](/reference/configuration/).

## The minimum

| Variable | Why |
|---|---|
| `SESSION_SECRET` | required, at least 32 bytes; the server will not start without it |
| `DATA_DIR` | where SQLite and the files live; must be persistent |
| `PUBLIC_URL` | the address people use, for links and the OAuth redirect |
| `GITLAB_CLIENT_ID`, `GITLAB_CLIENT_SECRET` | turn on sign-in; without them the server is open to everyone |

## Common changes

- **Upload limit:** `MAX_BODY_BYTES` caps each request. MCP uploads are base64, so the
  largest MCP file is about three quarters of it. An MCP upload is held in memory, so size the
  container's memory with it.
- **Who may sign in:** `ALLOWED_USERS`, a comma-separated list of GitLab usernames.
- **Token lifetime:** `TOKEN_EXPIRY_DAYS`, the default for new API tokens (90).
- **Object storage:** see [S3 object storage](/integrations/s3-object-storage/).
- **Conversions in a worker:** `CONVERT_MODE=worker` on the web process and a `paste-worker`
  process with the same `DATA_DIR` and storage settings.
- **Logs:** `LOG_LEVEL` (`info` by default).

Settings that are switched in the app, not the environment: **Run HTML pages** on
**Moderate** (admins only).

Configuration mistakes stop the server at start with a `startup_failed` log line that names
the setting, never its value.
