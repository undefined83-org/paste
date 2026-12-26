---
title: FAQ
description: Short answers to common questions.
sidebar:
  order: 5
---

**Can people without an account open my paste?**
: Yes, if it is public or unlisted and they have the link. A private paste is only for you.

**Is an unlisted paste secret?**
: Only as secret as its link. Add a password for anything sensitive.

**How large can an upload be?**
: Up to the server's `MAX_BODY_BYTES`, 50 MiB on paste.example. MCP uploads are
  base64, so about three quarters of that.

**How many attachments can a paste have?**
: There is no limit on the count.

**What happens when a paste expires?**
: It and its attachments are deleted within about 10 minutes.

**Can I keep the link when I change the content?**
: Yes. Edit it in the browser, `PATCH /api/pastes/{id}`, or MCP `update_paste`.

**I lost a token.**
: Tokens are shown once and stored only as a hash. Revoke it and create a new one.

**Does a conversion replace my file?**
: No. The result is added as a new attachment; the original stays.
