---
title: Add attachments
description: Attach images, video and files to a paste and embed them in Markdown.
sidebar:
  order: 5
---

## In the browser

Drop files on the attachments area of the create or edit form, or click it to browse. A
paste takes any number of attachments. They show as tiles at the end of the paste and open
full screen when clicked.

## Embed them in Markdown

Refer to an attachment by its name:

```md
![Login screen](attachment://login.png)
![Demo](attachment://demo.mp4)
```

Images render inline; a video attachment becomes a player.

## Through the API or MCP

```sh
curl -X POST https://paste.example/api/pastes/<id>/files \
  -H "Authorization: Bearer $PASTE_TOKEN" \
  -F file=@login.png -F name=login.png
```

MCP `add_attachment` returns a ready `markdown_ref` to paste into the body.
Names use lowercase letters, digits, `.`, `_` and `-`, start with a letter or digit, and are
at most 128 characters.
