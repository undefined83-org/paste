---
title: Object storage operations
description: Move existing bytes to the bucket, check readiness, and roll back.
sidebar:
  order: 7
---

Turning the bucket on is described in [S3 object storage](/integrations/s3-object-storage/).
After that, new uploads go to the bucket and existing rows keep serving from disk. Run these
commands in the pod (`kubectl exec deploy/paste -- …`), where the settings are already set.

## Move existing bytes

1. **Size it.** A dry run changes nothing and calls no bucket:

   ```sh
   paste-admin migrate-objects                 # files and attachments
   paste-admin migrate-objects --include-text  # also existing text bodies
   ```

2. **Move.** Each row is checked locally, uploaded, read back and compared by size and
   SHA-256, and only then switched to the bucket. A row that fails stays on disk and the
   command exits 1. It can be rerun at any time.

   ```sh
   paste-admin migrate-objects --apply
   ```

3. **Check** a snapshot copy of the volume with `verify-restore` (see
   [Backup and restore](/operations/backup-and-restore/)).
4. **Free the disk**, after a snapshot that still holds the local copies. Each object is read
   back again before its local file is deleted:

   ```sh
   paste-admin migrate-objects --remove-local            # counts only
   paste-admin migrate-objects --apply --remove-local
   ```

## Readiness

`paste-admin continuous-protection` prints `COMPLETE` and exits 0 only when
`OBJECT_STORE=s3` and no row is left on disk; otherwise `INCOMPLETE` with the counts, exit 1.
It checks placement, not the bytes.

## Roll back

Set `OBJECT_STORE=fs` and **keep** the `S3_*` settings: new uploads go to disk, and rows in
the bucket keep working. Removing the settings as well makes those rows answer 503, so do it
only when no row is in the bucket.
