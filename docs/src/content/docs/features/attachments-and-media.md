---
title: Images, video and files
description: Uploads, attachments and video playback across browsers.
sidebar:
  order: 2
---

## Uploads

A paste can be an image, a video or any other file instead of text. Images and video show in
the page; other files offer a download. The upload size limit is set per server
(`MAX_BODY_BYTES`; 50 MiB on paste.example), and non-file fields in a multipart upload
are capped at 20 MiB combined (413 beyond that).

## Attachments

Any paste can carry any number of named attachments next to its main content. Markdown embeds
them with `attachment://name`. Deleting the paste deletes its attachments. Each attachment
is served with an `ETag` and range support, and sits behind the same visibility and password
as its paste. See [Add attachments](/using/add-attachments/).

## Video that plays everywhere

An MP4 file can hold a format the viewer's browser cannot decode, such as HEVC, AV1 or 10-bit
video, and then plays sound over a black picture. Paste reads the codec of each video:

- The create form says so as soon as such a file is picked, and offers an H.264 copy.
- The owner can add the copy later from Edit.
- The copy is an extra attachment named `<name>.h264.mp4`. The original stays, and both can be
  downloaded.
- The player asks the browser whether it can play the original, and switches to the copy when
  it can't.

`/codecs` shows which formats the current browser can play.
