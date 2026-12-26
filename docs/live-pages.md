# Live pages, paste#43

The accepted reference is `alt-2rs`. Svelte uses the app's existing paper,
rail and buttons with the reference Spine styles in `public/static/live.css`.
`Source` is the only Spine control. `/moderate` shows `Live pages` with
`Run HTML pages`, saved on change. A no-JavaScript Save button keeps the form
usable without client code. No moderation action store exists.

The browser always gives agent code an opaque origin. Both the iframe attribute
and the page response independently sandbox it. The strict header applies on a
top-level visit as well. `/raw` cannot execute: only image, video,
audio, PDF and octet-stream keep their type there, and the rest is plain text.

The site switch controls subsequent loads and server requests. An already-loaded
document in another browser stays loaded until navigation or reload. There is no
remote kill channel. The route rejects new loads as soon as the setting is off.

## Additive migration and rollback

`livePagesUp` in `src/lib/server/storage/live-migration.ts` runs at Store startup,
inside a transaction. It adds `pastes.live INTEGER NOT NULL DEFAULT 0` and the
singleton `live_page_settings` table, initially enabled. It is idempotent and
never writes paste content, blob references, FTS rows, ownership, expiry,
passwords, attachments or storage backends. Existing pastes remain off.

Rolling code back needs no database change. Older code names columns explicitly
and ignores the additions. That keeps the saved flags for a later upgrade.
For a full schema rollback, stop all app and worker processes and call
`livePagesDown(db)` from the same module with a better-sqlite3 database handle.
It drops only the settings table and the live column in a transaction.
Up/down/up tests verify old metadata survives. Reapplying after a down migration
resets flags off and the site switch on. Back up the database first if flags need
to survive that optional destructive schema rollback.

The restore verifier still checks the same metadata/blob custody contract.
The feature writes no additional content files. Real-browser tests and security
mutation checks are reproducible through package.json scripts.
