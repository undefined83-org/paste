---
title: Convert a file
description: Turn an image, audio or video into another format.
sidebar:
  order: 6
---

1. Choose **Convert** in the top navigation.
2. Pick a file, or **Pick from one of your pastes**.
3. Pick the target format. Only formats this server can produce are offered.
4. Wait for the job. The queue shows its place, progress and an estimate, and **Cancel**
   stops it at once.

The result is added to the paste as a new attachment. The original is never changed.

For a video that some browsers cannot play, the create and edit forms also offer
**Convert to H.264** directly.

Through the API:

```sh
curl -X POST https://paste.example/api/pastes/<id>/convert \
  -H "Authorization: Bearer $PASTE_TOKEN" -H "Content-Type: application/json" \
  -d '{"source": "", "to": "mp3"}'          # "" = the paste's own file
curl https://paste.example/api/convert/jobs/<jobId> -H "Authorization: Bearer $PASTE_TOKEN"
```

MCP has `convert`, `convert_status` and `convert_cancel`. What can be converted, and the
limits, are on the [Conversions](/features/conversions/) page.
