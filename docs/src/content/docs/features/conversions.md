---
title: Conversions
description: Convert images, audio and video, and how the queue works.
sidebar:
  order: 4
---

A conversion turns a paste's file, or one of its attachments, into another format and adds
the result next to it as a new attachment. The original is never changed.

## Formats

The server offers only what its ffmpeg can do, checked at start. `/api/convert/formats`
lists what is on offer right now.

| Category | From | To | Limits |
|---|---|---|---|
| Images | PNG, JPEG, WebP, GIF (first frame); AVIF and HEIC when ffmpeg reads them | JPEG, PNG, WebP; AVIF when ffmpeg writes it | 50 MiB, 100 megapixels |
| Audio | any audio, or the sound of a video | MP3, AAC, Opus, FLAC, WAV | 500 MiB, 3 hours |
| Video | any video; GIF; MP4 and MOV | H.264 MP4; MP4 from GIF; GIF from clips up to 30 s | 400 MiB |

A file over a limit is refused (413), or the job fails with the reason once the file has been
measured. Media probing and conversions accept self-contained local media files only; playlist
and manifest formats (such as HLS, DASH or `ffconcat`) and external references are refused.

## The queue

- One job runs at a time per worker, in order, at low CPU priority.
- Each person can have up to 10 jobs waiting or running (429 beyond that).
- A job can be cancelled while it waits or runs; a stopped job leaves no partial file.
- Jobs survive a restart. A job whose worker crashed is marked failed rather than run again.
- The shared queue shows file names and owners for your own jobs and pastes and for public
  pastes without a password; any other job shows as a private paste.

Production runs conversions in a separate worker container. While no worker is running, no
formats are offered and new conversions are refused with 503; jobs already queued wait for it.
Operating the worker is described in [Deployment](/operations/deployment/).

See [Convert a file](/using/convert-a-file/) for the steps.
