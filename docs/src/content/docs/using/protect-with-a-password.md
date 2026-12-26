---
title: Protect a paste with a password
description: Set, change or remove a password, and open a protected paste.
sidebar:
  order: 4
---

A password works with any visibility. It is off unless you set one.

## Set one

- **Web form:** type it in the Password field, or select **Generate one** for a four-word
  passphrase. A generated passphrase is shown once, right after publishing.
- **API:** send `"password": "…"`, or `"generate_password": true` to get a passphrase back
  once in the answer's `password` field. For a raw `text/plain` body, use the
  `X-Paste-Password` header. Never put it in the query string; that is refused with 400.
- **MCP:** the upload tools take `password` or `generate_password`.

## Change or remove it

On the paste, open the **Password** menu: Change, Reset (for a generated passphrase) or
Remove. Through the API:

```sh
curl -X PATCH https://paste.example/api/pastes/<id> \
  -H "Authorization: Bearer $PASTE_TOKEN" -H "Content-Type: application/json" \
  -d '{"password": ""}'        # "" removes it; {"generate_password": true} resets it
```

Changing or removing the password signs out every browser that had unlocked the paste.

## Open a protected paste

- **Browser:** the link shows a password card. The right password unlocks the paste in that
  browser for 7 days.
- **API and downloads:** send `X-Paste-Password: <password>`. A browser that unlocked the
  paste, its owner and admins don't need it.
- **MCP:** pass `password` to `get_paste` or `list_attachments`.

The owner and admins never need it. After 10 wrong guesses on the paste in 15 minutes, from
anyone, further tries get 429 with `Retry-After`. One client also gets at most 100 guesses in
15 minutes across all pastes.
