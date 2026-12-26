---
title: Configuration reference
description: Every Paste setting, read from environment variables.
sidebar:
  order: 3
---

## Server

| Variable | Default | Meaning |
|---|---|---|
| `LISTEN` | `:8080` | bind address (production build) |
| `PUBLIC_URL` | `http://localhost:8080` | the externally reachable base URL |
| `DATA_DIR` | `./data` | SQLite and file storage root |
| `MAX_BODY_BYTES` | `419430400` (400 MiB) | largest request; `docker-compose.yml` sets 50 MiB |
| `KEEP_ALIVE_TIMEOUT` | `3660` | seconds an idle connection stays open; longer than the proxy's |
| `TRUST_PROXY` | `false` | honour `X-Forwarded-*` for scheme, host and client address |
| `PORT`, `HOST` | from `LISTEN` | override the bind port and host (the production launcher sets them from `LISTEN`) |
| `ORIGIN` | `PUBLIC_URL` | the origin SvelteKit checks form posts against |
| `XFF_DEPTH` | `1` with `TRUST_PROXY` | how many proxies to skip in `X-Forwarded-For` |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent` |
| `PASTE_PURGE` | on | `off` stops the expiry purge and conversion resume, for restore drills |
| `PASTE_SECRET_REDACTION_ENABLED` | `false` (`true` in Compose) | `true` scrubs high-confidence secrets (`[redacted]`) before persisting text pastes, updates, and text attachments, returning `redactions_count` and `X-Paste-Redactions` when redaction occurs; set `false` for instant rollback |
| `METRICS_PORT` | none | optional private plain-HTTP port for Prometheus `0.0.4` `/metrics` scraping (`9464` in production); never served on the public HTTP listener |
| `OBSERVATORY_ENDPOINT`, `OBSERVATORY_APP_KEY` | none | optional browser telemetry (both or neither, HTTPS endpoint); empty sends zero telemetry |

## Sign-in and tokens

| Variable | Default | Meaning |
|---|---|---|
| `SESSION_SECRET` | required | at least 32 bytes; key for sessions and password unlocks |
| `GITLAB_URL` | `https://gitlab.example` | the OAuth issuer |
| `GITLAB_CLIENT_ID`, `GITLAB_CLIENT_SECRET` | none | the GitLab application; without them, open mode |
| `GITLAB_SIGN_IN` | `true` | `false` leaves Zitadel as the only way for people to sign in; needs the Zitadel settings |
| `ALLOWED_USERS` | none | comma-separated GitLab usernames allowed to sign in |
| `ZITADEL_ISSUER` | none | the Zitadel origin, without a path; turns on **Continue with U83 SSO** |
| `ZITADEL_CLIENT_ID`, `ZITADEL_CLIENT_SECRET` | none | the Zitadel web client |
| `ZITADEL_USERS` | none | comma-separated `zitadelId=gitlabId` pairs: who may sign in, and to which account |
| `ZITADEL_PROJECT_ID` | none | the Zitadel project that agents' tokens are issued for |
| `ZITADEL_AGENTS` | none | comma-separated `machineUserId=local:name` pairs: agents that may open a 15-minute browser session |
| `OIDC_ISSUER` | none | generic OIDC issuer URL (HTTPS); enables **Continue with SSO** at `/auth/oidc/start` |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | none | generic OIDC client credentials (`*_FILE` supported for secret) |
| `OIDC_AUTHORIZATION_URL`, `OIDC_TOKEN_URL`, `OIDC_JWKS_URL` | none | explicit HTTPS endpoints for the OIDC provider (no runtime discovery) |
| `OIDC_SCOPES` | `openid profile email` | space- or comma-separated scopes requested from the OIDC provider |
| `OIDC_ALLOWED_USERS` | none | comma-separated allowlist of `sub`, username, or email values (empty allows any verified user) |
| `TOKEN_EXPIRY_DAYS` | `90` | default lifetime of new API tokens, 1 to 36500 |
| `PASTE_ADMIN_USERNAME` | `local-admin` | the local admin, id `local:<username>` |
| `PASTE_ADMIN_BOOTSTRAP_TOKEN` | none | seeded as the first admin token if the admin has none |

## Object storage

| Variable | Default | Meaning |
|---|---|---|
| `OBJECT_STORE` | `fs` | where new upload bytes go: `fs` (`DATA_DIR`) or `s3` |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET` | none | the bucket; required with `s3` |
| `S3_ACCESS_KEY_ID` / `S3_ACCESS_KEY_ID_FILE` | none | the key, or a file holding it; never logged |
| `S3_SECRET_ACCESS_KEY` / `S3_SECRET_ACCESS_KEY_FILE` | none | the secret, or a file holding it; never logged |
| `S3_FORCE_PATH_STYLE` | `false` | `true` for stores that need path-style URLs |

Set all `S3_*` settings or none; rows already in the bucket are served whenever they are set.

## Conversions

| Variable | Default | Meaning |
|---|---|---|
| `FFMPEG_PATH`, `FFPROBE_PATH` | `ffmpeg`, `ffprobe` | the binaries; formats are what this ffmpeg reports |
| `CONVERT_MODE` | `inline` | `inline`: the web process converts; `worker`: `paste-worker` does |
| `CONVERT_SCRATCH_DIR` | `$TMPDIR/paste-convert` | per-job working directories, removed after each job |
| `CONVERT_OUTPUT_MAX_BYTES` | `2147483648` (2 GiB) | largest output of one job |
| `WORKER_HEARTBEAT_FILE` | `$TMPDIR/paste-worker.alive` | worker only: the file `paste-worker health` reads |
| `WORKER_HEARTBEAT_MS` | `10000` | worker only: heartbeat interval, at most 20000 |
