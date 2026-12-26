---
title: Publish from a script
description: Create, read, edit and delete pastes with curl and an API token.
sidebar:
  order: 2
---

You need an API token with the `write` scope to publish, and `read` as well to read pastes
back; see [Manage API tokens](/using/manage-api-tokens/).
Every request sends it as `Authorization: Bearer <token>`.

```sh
export PASTE_TOKEN=...            # never put it in a URL
BASE=https://paste.example
```

## Text

```sh
# JSON
curl -X POST $BASE/api/pastes \
  -H "Authorization: Bearer $PASTE_TOKEN" -H "Content-Type: application/json" \
  -d '{"content":"hello","language":"go","expires_in":"7d"}'

# A file's contents as the raw body
curl -X POST "$BASE/api/pastes?expires_in=1d" \
  -H "Authorization: Bearer $PASTE_TOKEN" -H "Content-Type: text/plain" \
  --data-binary @notes.txt
```

The answer is the paste's metadata as JSON, with its `id` and `url`.

## Images, video and other files

```sh
curl -X POST $BASE/api/uploads \
  -H "Authorization: Bearer $PASTE_TOKEN" \
  -F file=@screenshot.png -F expires_in=7d
```

Add `-F convert=h264` to a video upload to queue a copy that plays in every browser. It is
skipped when the file is not a video.

## Read, edit and delete

```sh
curl $BASE/api/pastes/<id> -H "Authorization: Bearer $PASTE_TOKEN"      # metadata
curl $BASE/<id>/raw -H "Authorization: Bearer $PASTE_TOKEN"             # content
curl -X PATCH $BASE/api/pastes/<id> -H "Authorization: Bearer $PASTE_TOKEN" \
  -H "Content-Type: application/json" -d '{"content":"new text"}'         # same URL
curl -X DELETE $BASE/api/pastes/<id> -H "Authorization: Bearer $PASTE_TOKEN"
```

Without `expires_in`, an API paste expires in 90 days. Every endpoint and field is in the
[API reference](/reference/api/).
