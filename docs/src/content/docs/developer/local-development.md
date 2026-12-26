---
title: Local development
description: Run, test and build Paste on your machine.
sidebar:
  order: 2
---

Node 22. `better-sqlite3` is native: `npm ci` downloads a prebuilt binary, and falls back to
compiling with Python, make and a C++ compiler.

```sh
npm ci
DATA_DIR=./data SESSION_SECRET=$(openssl rand -hex 32) npm run dev   # http://localhost:5173
```

Without `GITLAB_CLIENT_*` the server runs in open mode and logs a warning; that is the
intended development default. Admin routes still need an admin token
([Admin and CLI](/operations/admin-and-cli/)).

## Checks

```sh
npm run check                       # svelte-check and TypeScript
npm test                            # vitest: unit and route tests
npm run build                       # app and CLIs into build/
node test/conformance/run.mjs --target ts    # HTTP conformance against the build
npm run test:browser                # real browser tests; npx playwright install chromium first
npm run test:security-mutations     # remove each protection, expect its test to fail
```

Tests sit next to their modules (`*.test.ts`). The object store is tested against an
in-memory fake and against `s3rver` started in the test process, so no network or Docker is
needed. ffmpeg tests run when ffmpeg is installed.

## Production build

```sh
npm run build
DATA_DIR=./data SESSION_SECRET=... npm start      # :8080
npm run worker                                    # with CONVERT_MODE=worker on the server
```

## This site

```sh
cd docs
npm ci
npm run dev       # http://localhost:4321
npm run build     # what CI runs; fails on broken links
```
