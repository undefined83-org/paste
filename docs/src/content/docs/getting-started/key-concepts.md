---
title: Key concepts
description: The words Paste uses, and what each one means.
sidebar:
  order: 3
---

**Paste**
: One piece of content behind a short link. Its kind is text, image, video or file.

**ID and slug**
: Every paste gets a random 8-character ID. Its owner can choose a custom slug instead:
  3 to 40 lowercase letters, digits and single hyphens, not all digits, and not a reserved
  word such as `api` or `search`. IDs and slugs share one namespace.

**Attachment**
: A named file added to a paste, next to its main content. Markdown in the body embeds one
  with `![](attachment://name.png)`. A paste can have any number of them.

**Visibility**
: `public` (listed on `/pastes`), `unlisted` (anyone with the link, the default) or
  `private` (only the owner). See [Visibility and passwords](/features/visibility-and-passwords/).

**Password**
: An optional lock on any paste, whatever its visibility. A visitor enters it once and the
  browser stays unlocked for 7 days.

**Expiry**
: When the paste is deleted: `1h`, `1d`, `7d`, `30d`, `90d` or `permanent`. API and MCP
  uploads without a choice expire in 90 days; the web form preselects 30 days.

**API token**
: A personal bearer token for the REST API and the MCP server. It has an expiry and the
  scopes `read`, `write` or both. See [Manage API tokens](/using/manage-api-tokens/).

**Conversion**
: A job that turns a paste's file or attachment into another format and adds the result as a
  new attachment. See [Conversions](/features/conversions/).

**Live page**
: A paste whose complete HTML document runs as a sandboxed page instead of showing as source.
  See [Interactive HTML pages](/features/interactive-pages/).

**Open mode**
: A server started without GitLab OAuth settings. Nobody signs in and every page is open.
  It is for local development only.
