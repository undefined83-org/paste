---
title: Troubleshooting
description: Common problems and what to do about them.
sidebar:
  order: 5
---

**The server exits at start.**
: Read the `startup_failed` line (`worker_start_failed` for the worker). `config_key` names
  the setting: `SESSION_SECRET` shorter than 32 bytes or partial `S3_*` settings for the
  server, `WORKER_HEARTBEAT_MS` above 20000 for the worker.

**A video plays sound over a black picture.**
: The browser cannot decode its format (often HEVC or 10-bit). Add an H.264 copy from Edit;
  see [Images, video and files](/features/attachments-and-media/).

**`503 storage unavailable` on a file.**
: The bucket can't be reached, or the row is in the bucket and the server has no `S3_*`
  settings. Check `request_failed` for `s3_status` and `s3_code`, and the startup line
  `object_rows_without_s3_settings`.

**Conversions say they are paused (503).**
: No conversion worker has been seen for a minute. Check the `paste-worker` container and its
  logs. Jobs already queued wait for it.

**`401 password required` from the API.**
: The paste is protected. Send `X-Paste-Password`; a query-string password is refused.

**`429` on a protected paste.**
: 10 wrong guesses on that paste in 15 minutes, from any client, or 100 from that client on
  any pastes. Wait for `Retry-After`. Counts are kept in the `guess_limits` table of
  `paste.sqlite`, so a restart keeps them; the owner can still open the paste.

**An upload fails with 413.**
: It is larger than `MAX_BODY_BYTES`. For MCP, remember base64 adds a third.

**The token works on the API but MCP refuses a tool.**
: The token lacks the tool's scope; read-only tokens can't upload.

**Sign-in returns to the start page.**
: The sign-in flow belongs to the browser that started it; start again from
  `/auth/login` in the same browser. Check `ALLOWED_USERS` if a person is refused.

**A route answers 404 for something that exists.**
: Private pastes answer 404 to anyone but the owner, on purpose.
