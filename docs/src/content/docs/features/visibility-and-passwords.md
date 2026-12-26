---
title: Visibility and passwords
description: Who can see a paste, and how passwords add a second lock.
sidebar:
  order: 3
---

## Visibility

| Visibility | Who can open it | Listed on `/pastes` |
|---|---|---|
| `public` | anyone with the link | yes |
| `unlisted` (default) | anyone with the link | no |
| `private` | only the owner | no |

Anyone with the link of an unlisted paste can open it without signing in, so it works for
sharing. Both `unlisted` and `private` pastes emit `X-Robots-Tag: noindex, nofollow` on view,
raw, download, attachment, live page, and rendered endpoints, plus
`<meta name="robots" content="noindex, nofollow">` on HTML views, so search engines do not index
them. A private paste, or one that does not exist, answers 404 to everyone else, so its
existence never shows.

## Passwords

A password is a separate lock and works with any visibility.

- Set your own, or have Paste generate a four-word passphrase, shown once.
- Visitors see a password card; the right password unlocks that paste in their browser for
  7 days. Scripts send `X-Paste-Password`; MCP tools take `password`.
- The owner and admins never need it.
- Wrong guesses are limited per paste and per client. After 10 guesses on one paste in
  15 minutes, from any number of clients, or 100 guesses from one client across all pastes,
  further tries get 429 for the rest of the window. A right password resets the paste's count.
- Only a slow scrypt hash is stored. Changing or removing the password ends every unlock.
- Lists still show a protected paste, with a key icon. Filtering on `/mine` matches only your
  own paste filenames and IDs, never paste contents.

The steps are in [Protect a paste with a password](/using/protect-with-a-password/).

## Burn-after-reading and view limits

Any paste can carry a view limit (`max_views`, from `1` to `100`):

- Choose **Burn after 1 view**, **5 views**, or **10 views** in the composer (or pass `max_views`
  to the REST API or MCP upload tools).
- Opening `GET /{id}` in a browser shows a confirmation card without consuming a view or exposing
  the paste title or body, so chat link previews and crawlers never burn the link.
- Clicking **Reveal & burn** (or **Reveal paste**) submits `POST /{id}?/reveal`, atomically
  consumes one view, and deletes the paste row, blobs, and attachments permanently once the last
  view is read. Reloading afterwards returns `404`.
- `GET /api/pastes/{id}`, `GET /{id}/raw`, `GET /{id}/dl`, and MCP `get_paste` each consume one
  view atomically (and delete after reading the final view). `HEAD` requests never consume a view.
- View-limited pastes always emit `X-Robots-Tag: noindex, nofollow` and `Cache-Control: no-store`,
  and show a `burn <remaining>/<max>` badge on `/mine`.

## Browser end-to-end encryption (E2EE)

Under **Protection** in the composer, select **E2EE** to encrypt a text paste locally in your
browser before upload:

- The browser encrypts `{ filename, content, language }` with a fresh 256-bit Web Crypto
  AES-256-GCM key and a random 12-byte IV, then uploads only the ciphertext JSON envelope with
  `encrypted: true` and a placeholder filename (`encrypted.txt`).
- The decryption key stays in the URL fragment (`#k=…`), which browsers never send to the server.
  Use **Copy link + #key** to share the full link; if a visitor opens the link without `#k=…`, the
  viewer prompts for the key locally without contacting the server.
- Encrypted pastes skip server-side secret redaction and Markdown rendering, always emit
  `noindex, nofollow`, and show an `e2ee` badge on `/mine`.
