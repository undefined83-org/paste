---
title: Architecture
description: How the code is organised and how a request flows through it.
sidebar:
  order: 1
---

Paste is one SvelteKit 2 / Svelte 5 application in TypeScript, built with adapter-node for
Node 22. Server code is in `src/lib/server/`; pages and endpoints in `src/routes/` are thin
wrappers over it.

## A request

```mermaid
flowchart LR
  req[Request] --> pipe[pipeline.ts: request id, body cap, identity, cross-site check, JSON log]
  pipe --> gate[gate.ts: route table, auth gate, token scope]
  gate --> route[src/routes handler]
  route --> lib[src/lib/server: api, mcp, render, storage]
  lib --> sqlite[(SQLite)]
  lib --> blobs[(Disk or bucket)]
```

- **`pipeline.ts`** runs for every request: it caps the body, resolves the identity (session
  cookie or bearer token), refuses cross-site browser writes, and logs one `request` line.
- **`gate.ts`** is the security boundary: one table maps each method and path to its gate
  (public, web, API, admin, OAuth). A route missing from it answers 404. Routes only add
  per-object checks: `canAccess` for visibility, then the password gate, then ownership.
- **`render.ts`** is the only Markdown pipeline (marked, then sanitize-html). The view page
  and the preview endpoint both call it.

## Code map

| Path | Holds |
|---|---|
| `src/lib/server/storage/` | SQLite metadata, sharded files on disk, the S3 client, migrations |
| `src/lib/server/api/` | REST handlers: JSON, raw text, multipart, admin, file serving with ranges |
| `src/lib/server/auth/` | GitLab OAuth through `@paste/auth`, sessions, tokens, admin checks |
| `src/lib/server/mcp/` | JSON-RPC transport and the fourteen tools |
| `src/lib/server/password.ts` | scrypt hashes, passphrases, unlock cookies, the password gate |
| `src/lib/server/convert*.ts`, `worker.ts` | conversion registry, engine and the worker process |
| `src/lib/server/live.ts` | live page eligibility |
| `src/lib/components/`, `src/lib/client/` | the page shell, create/edit form, browser helpers |
| `scripts/` | `admin.ts`, `verify-restore.ts`, `worker.ts`, and `start.js` (production entry) |
| `public/static/` | CSS, fonts and favicon, served at `/static/` |
| `test/conformance/` | the black-box HTTP suite and its recorded answers |

## Storage

SQLite (better-sqlite3) holds pastes, attachments, users, tokens,
sessions, conversions and settings. Bytes live under `DATA_DIR/blobs/<aa>/` and
`DATA_DIR/attachments/<aa>/<paste>/`, sharded by the first two ID characters and named with
part of their SHA-256, or in the bucket under `pastes/` and `attachments/`. Each row records
its backend.

Writes keep one rule, which makes any snapshot restorable: bytes are durable before their row
commits, and a row is removed before its bytes.

## Conversions

Jobs live in the `conversions` table. A worker claims a job with a 2-minute lease renewed every
30 seconds, runs ffmpeg in its own scratch directory, and adds the output as an attachment.
The web process and `paste-worker` share the SQLite file in one pod; the lease makes that safe.
The repository's `docs/conversions.md` has the full design.
