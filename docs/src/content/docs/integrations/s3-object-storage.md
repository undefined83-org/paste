---
title: S3 object storage
description: Keep paste and attachment bytes in an S3-compatible bucket.
sidebar:
  order: 3
---

By default Paste keeps every byte under `DATA_DIR`. With `OBJECT_STORE=s3`, new uploads go to
an S3-compatible bucket instead, such as Hetzner Object Storage. The SQLite
metadata always stays in `DATA_DIR`.

## What the bucket needs

A private bucket and credentials that can `PutObject`, `GetObject` (with `HeadObject`) and
`DeleteObject` on the `pastes/*` and `attachments/*` prefixes. Normal operation never lists
the bucket or sets ACLs.

## Settings

| Variable | Example |
|---|---|
| `OBJECT_STORE` | `s3` |
| `S3_ENDPOINT` | `https://fsn1.your-objectstorage.com` |
| `S3_REGION` | `fsn1` |
| `S3_BUCKET` | the bucket name |
| `S3_ACCESS_KEY_ID` or `S3_ACCESS_KEY_ID_FILE` | the key, or a file holding it |
| `S3_SECRET_ACCESS_KEY` or `S3_SECRET_ACCESS_KEY_FILE` | the secret, or a file holding it |
| `S3_FORCE_PATH_STYLE` | `true` only for stores that need path-style URLs |

Set all of them or none: partial settings stop the server at start, naming what is missing.

## How it behaves

- Every row records whether its bytes are on disk or in the bucket, so both can exist at once.
  `OBJECT_STORE` only decides where new uploads go.
- Bytes are always served through Paste, never by a presigned link, so visibility and
  passwords still apply. If the bucket can't be reached, those requests answer
  `503 storage unavailable`.
- An upload is written to the bucket and checked before its row is saved; a delete removes
  the row first and the object after.
- Backups of the bucket are the bucket's job: turn on versioning.

Moving existing bytes, checking readiness and rolling back are in
[Object storage operations](/operations/object-storage/).
