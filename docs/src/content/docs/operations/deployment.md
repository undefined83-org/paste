---
title: Deployment
description: How Paste runs in production, and how to run it elsewhere.
sidebar:
  order: 1
---

## Production

paste.example runs on the Kubernetes cluster as the `paste` HelmRelease in
`deployment` (`paste/release.yaml`). Flux applies it.

The pod has two containers on one volume:

| Container | Runs | Probes |
|---|---|---|
| web | the app on port 8080 (`CONVERT_MODE=worker`) | `GET /healthz` |
| `paste-worker` | conversions with ffmpeg, 1 CPU and 1 GiB of its own | exec `paste-worker health` |

SQLite cannot be shared between pods or nodes, so the app runs as a single replica and the
worker sits in the same pod rather than in a separate Deployment. A worker restart makes the
pod unready for a few seconds.

## The image contract

- Listens on `:8080`, runs as uid and gid 1000.
- Keeps all state in `/data` (plus the bucket with `OBJECT_STORE=s3`); writes nothing outside
  `/data` and `/tmp`, so a read-only root filesystem works.
- Ships `paste-admin`, `verify-restore` and `paste-worker` on `PATH`.
- `scripts/start.js` maps `LISTEN`, `PUBLIC_URL` and `TRUST_PROXY` onto adapter-node's own
  variables; adapter-node's body limit is off because the app enforces `MAX_BODY_BYTES`.

Behind a reverse proxy set `TRUST_PROXY=true`, so client addresses and the scheme come from
`X-Forwarded-*`. Keep `KEEP_ALIVE_TIMEOUT` (default 3660 s) longer than the proxy's idle
timeout.

## Elsewhere

`docker-compose.yml` runs one container for local stand-up; see the
[Quickstart](/getting-started/quickstart/). Any host works that gives the image a persistent
`/data`, the settings in the [Configuration reference](/reference/configuration/) and,
for sign-in, a GitLab application ([GitLab sign-in](/integrations/gitlab-sign-in/)).

Never expose a server in open mode (no OAuth settings) to a network: everyone could use it.
