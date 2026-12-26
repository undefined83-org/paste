---
title: Contributing
description: How changes are made, reviewed and merged.
sidebar:
  order: 3
---

1. Branch from `main` and open a merge request on
   [undefined83-org/paste](https://github.com/undefined83-org/paste).
2. Keep `npm run check`, `npm test`, the build and the conformance suite green; CI runs them
   all.
3. Change these docs in the same merge request as the behaviour they describe.
4. A change people will see needs before and after screenshots at phone and desktop width.
5. Merge when CI passes. The merge is the release ([Releases](/operations/releases/)).

## Rules that keep it safe

- Every new route goes into the table in `src/lib/server/gate.ts`, in the right gate. Never
  put a route that changes something into `public`.
- Check visibility (`canAccess`) before the password, and the password before ownership.
  Refuse with 404, not 403, so private pastes stay invisible.
- Render Markdown only through `src/lib/server/render.ts`, and add a test with every new
  sanitiser allowance.
- Never log a password, token or paste content, and never put a password in a URL.
- Keep the write order: bytes durable before the row, row removed before the bytes.
- A route in `src/lib/api/operations.ts` takes its request and response shapes from the zod
  schemas in `src/lib/api/`. After changing one, run `npm run openapi` and commit
  `openapi.json`. Tests fail when a response doesn't match its schema, and CI fails on a
  breaking change: add a new field or route instead of renaming or removing one.
- Browser code takes its API types from those schemas and parses every answer with them,
  never `as T`. Schemas the browser parses live in `src/lib/api/wire.ts`, written with
  `zod/mini`, so the client ships the small build of zod.
- Schema changes are additive, with a way back for anything that is not.

The repository's `CLAUDE.md` lists the remaining conventions and gotchas.
