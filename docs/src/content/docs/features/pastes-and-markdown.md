---
title: Pastes and Markdown
description: Short links, slugs, expiry, editing and the Markdown renderer.
sidebar:
  order: 1
---

## Links

Each paste gets a random 8-character ID: `paste.example/aB3dE6gH`. The owner can pick
a custom slug instead (3 to 40 characters of `a-z`, `0-9` and single hyphens, not all digits,
not a reserved word such as `api`, `mine` or `search`). The create form checks a slug as you
type. Every paste also has:

| URL | Gives |
|---|---|
| `/{id}` | the page |
| `/{id}/raw` | the bytes, with HTTP range support |
| `/{id}/dl` | the bytes as a download |
| `/{id}/files/{name}` | an attachment (`/raw` and `/dl` work there too) |

`/raw` keeps the real type only for images, video, audio, PDF and binary files. Everything
else, HTML and SVG included, is served as plain text that cannot run.

## Expiry

`1h`, `1d`, `7d`, `30d`, `90d` or `permanent`; the API and MCP also take any positive
duration such as `30m` or `1h30m`. The web form preselects 30 days; API and MCP
uploads without `expires_in` expire in 90 days. Expired pastes and their files are deleted
every 10 minutes.

## Editing

The owner can change the text, file name, language, visibility, expiry and password. The link
stays the same. Through the API that is `PATCH /api/pastes/{id}`. MCP `update_paste` changes
the content, file name, language and `live` only.

## Markdown

A paste is Markdown when its language is `md`, `markdown` or `gfm`, or its file name ends in
`.md`, `.markdown`, `.mdown` or `.mkd`. It renders by default; `?render=raw` shows the source.

- GitHub-flavoured Markdown: tables, task lists, strikethrough and autolinks.
- Raw HTML inside Markdown is dropped, and the output is sanitised again, so a paste can't run
  scripts on the page. (For pages that should run, see
  [Interactive HTML pages](/features/interactive-pages/).)
- `attachment://name` links and images point at the paste's attachments; a video attachment
  becomes a player.
- With two or more level-2 headings, the side panel shows a **Contents** list that follows
  your scroll position.
- The create form's Preview uses the same renderer, so what you see is what gets published.

## Code, diff and JSON views

Non-rendered text and code pastes include interactive viewer controls in the browser:

- **Line numbers and `#L` anchors:** Click a line number to highlight `#L<n>` or Shift-click
  another line to highlight `#L<start>-L<end>`, update the URL fragment, and copy a direct link
  to the selected line range. Opening a link with `#L4` or `#L4-L6` highlights and scrolls to
  that range automatically.
- **Unified diffs:** Pastes with language `diff`/`patch`, a `.diff`/`.patch` filename, or
  unified diff headers (`--- ` / `+++ ` / `@@ `) colorize added lines, removed lines, and hunk
  headers.
- **Collapsible JSON tree:** Valid JSON pastes (`.json` filename or `json` language, up to
  256 KiB) show a **Lines | Tree** toggle to inspect nested objects and arrays interactively.
