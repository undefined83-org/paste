---
title: Backup and restore
description: What a backup must contain, and how to prove a restore works.
sidebar:
  order: 8
---

## What to back up

- **The data volume** (`/data`): SQLite and every file not in the bucket. An atomic snapshot
  taken while the service runs is consistent: a row is saved only after its bytes are durable,
  and a delete removes the row before the bytes.
- **The bucket**, with `OBJECT_STORE=s3`: turn on versioning and keep old versions at least as
  long as volume snapshots, because a restored database can name objects deleted since.

Edits and deletes remove the old bytes, but a failed removal is not retried, so files that no
row names can remain. They are harmless.

## Check a restore

Work on a **copy** of the restored volume; opening SQLite writes to it.

```sh
verify-restore /path/to/copy                   # 0 clean, 1 damaged, 2 could not tell
verify-restore -restore-objects /path/to/copy  # are deleted objects restorable? changes nothing
verify-restore -restore-objects -apply /path/to/copy
```

The verifier checks SQLite's integrity, then that every row's bytes exist, on disk or in the
bucket named by the `S3_*` settings. It compares paste bodies by size, because their rows
store no digest, and attachments by size and digest. It prints how many rows it
checked; zero findings mean nothing without those counts. Without `S3_*` settings, rows in
the bucket make it exit 2.

To prove the restored server also serves the bytes, start the same image on the copy with no
ingress and `PASTE_PURGE=off`, then:

```sh
verify-restore -api http://127.0.0.1:8080 -canary <id> -sample 20 /path/to/copy
```

A canary is an unlisted paste written just before the snapshot. `PASTE_PURGE=off` matters:
the copy points at the live bucket, and the expiry purge would delete objects there.
