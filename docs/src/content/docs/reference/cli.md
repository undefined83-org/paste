---
title: CLI reference
description: The command-line tools shipped in the image.
sidebar:
  order: 4
---

| Tool | Locally, after `npm run build` | Purpose |
|---|---|---|
| `paste-admin` | `npm run admin -- <command>` | users, tokens, migrations; see [Admin and CLI](/operations/admin-and-cli/) |
| `verify-restore` | `npm run verify-restore -- <dir>` | check a restored data directory; see [Backup and restore](/operations/backup-and-restore/) |
| `paste-worker` | `npm run worker` | run conversions; `paste-worker health` is its probe |

## verify-restore flags

| Flag | Does |
|---|---|
| *(none)* | check SQLite and every row's bytes; exit 0 clean, 1 damaged, 2 could not tell |
| `-list-unreferenced` | list files no row names |
| `-restore-objects` | report whether deleted bucket objects can be restored; `-apply` restores them |
| `-skip-object-store` | report bucket rows as not checked instead of exiting 2 |
| `-list-object-orphans` | list bucket objects no row names (needs `ListBucket`) |
| `-api URL` | read back through a running server; with `-canary IDs` and `-sample N` |

Run `paste-admin help` for every command and its flags.
