---
title: MCP tools
description: Every tool the MCP server offers, with its arguments and scope.
sidebar:
  order: 2
---

The server is at `/mcp`; see [MCP clients](/integrations/mcp-clients/). Required arguments are
in bold. `visibility` is `public`, `unlisted` or `private`; `expires_in` is `1h`, `1d`,
`7d`, `30d`, `90d`, any positive duration such as `30m`, or `permanent` (default `90d`). The
upload tools also take `password` (your own), `generate_password` (a passphrase returned once),
and `max_views` (an integer from `1` to `100` that deletes the paste permanently after that many
opens; `1` burns after reading).

| Tool | Arguments | Scope | Returns |
|---|---|---|---|
| `upload_text` | **`content`**, `filename`, `language`, `visibility`, `slug`, `expires_in`, `max_views`, `live` | write | URL, `live_status`, and optional `max_views` / `views_remaining` |
| `upload_image` | **`content`** (base64), `filename`, `content_type`, `visibility`, `slug`, `expires_in`, `max_views` | write | URL and optional `max_views` / `views_remaining` |
| `upload_video` | **`content`** (base64), `filename`, `content_type`, `visibility`, `slug`, `expires_in`, `max_views` | write | URL and the video's format facts |
| `upload_file` | **`content`** (base64), **`filename`**, `content_type`, `visibility`, `slug`, `expires_in`, `max_views` | write | URL and optional `max_views` / `views_remaining` |
| `get_paste` | **`id`**, `password`, `start_line`, `end_line`, `include_attachments` | read | metadata, inline text (or bounded line slice), and optional attachment summary; consumes 1 view on view-limited pastes |
| `list_pastes` | `limit` (1 to 100, default 20), `cursor`, `kind` (`text`\|`image`\|`video`\|`file`), `visibility` | read | your own pastes only, newest first, with `next_cursor` when more exist |
| `delete_paste` | **`id`** | write | owner only, or anyone for a paste with no owner |
| `update_paste` | **`id`** (ID or slug), `content` (text pastes), `filename`, `language`, `live`, `visibility`, `expires_in`, `password` (`""` removes), `generate_password` | write | owner only; same URL, updated settings, and one-time passphrase when generated |
| `add_attachment` | **`paste_id`**, **`name`**, **`content`** (base64), `content_type` | write | owner only; a ready `markdown_ref` |
| `list_attachments` | **`paste_id`**, `password` | read | the paste's attachments |
| `delete_attachment` | **`paste_id`**, **`name`** | write | owner only |
| `convert` | **`id`**, **`to`** (format id such as `jpeg`, `mp3`, `gif`), `source` (attachment name; empty = the paste's file) | write | owner only; the queued job |
| `convert_status` | **`job_id`** | read | state, queue position, progress and output |
| `convert_cancel` | **`job_id`** | write | the cancelled job |

A tool the token's scope does not allow answers `forbidden: write scope required` (or
`read`). For a paste the token cannot see, it answers `paste not found` instead, so the
answer never reveals that the paste exists. Format ids come from `GET /api/convert/formats`.
