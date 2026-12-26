# Logging

Server, worker and CLI code log through one pino logger, `src/lib/server/logging.ts`. Each line is
one JSON object:

```json
{"level":"error","time":"2026-11-28T07:29:36.089Z","service":"paste","request_id":"…","err":{"category":"system","code":"ECONNRESET"},"msg":"request_failed"}
```

- `level` is a word (`info`, `warn`, `error`, `fatal`); `time` is ISO 8601; `service` is `paste`.
  The worker adds `process: "worker"`; the operator CLIs (`paste-admin`, `verify-restore`) log
  with `process: "cli"` on stderr, because their stdout carries their output.
- `msg` is a fixed snake_case event name. Ids and counts go in their own fields.
- `err` goes through `safeErr` (`src/lib/server/safe-err.ts`, copied unchanged from the shared
  structured-logging standard except its code list). It writes the category, a known Node,
  libuv or Postgres code, errno, syscall and HTTP status of the error and up to three causes, and
  never a message, stack, path or value taken from the error.
- Fields named `token`, `password` or `secret`, and request authorization and cookie headers,
  are written as `[redacted]`.
- `LOG_LEVEL` sets the lowest level written: `fatal`, `error`, `warn`, `info` (default), `debug`,
  `trace` or `silent`. A blank or unknown value means `info`.

| Event | Level | Fields |
|---|---|---|
| `request` | info | `request_id`, `method`, `path` (no query string), `status`, `duration_ms`, `remote` |
| `request_failed` | error | `request_id`, `err`, `s3_status`, `s3_code` ([upload failures](upload-failure-diagnostics.md)); server errors only, a 404 is just its `request` line |
| `startup_failed`, `worker_start_failed` | fatal | `err`, `config_key` (the setting a configuration error names, never its value); the process exits 1 |
| `upload_storage` | info | `backend` (`fs` or `s3`), `store` (endpoint origin and path, and bucket; never userinfo or query) |
| `object_rows_without_s3_settings` | warn | `count` of rows that answer 503 |
| `object_delete_failed_orphaned`, `object_delete_skipped_orphaned`, `object_left_without_s3_settings` | warn | `key`, `paste`, `err` |
| `oauth_enabled` / `open_mode_no_oauth` | info / warn | GitLab URL and redirect (origin and path), allowed users |
| `sign_in_failed` | error | `issuer`, `subject`, `err` |
| `sign_in_refused_deactivated`, `sign_in_refused_username_reserved`, `sign_in_username_moved_aside` | warn | `issuer`, `subject`, user ids and names |
| `expired_pastes_purged` / `purge_failed` | info / error | `count` / `err` |
| `conversion_done`, `conversion_failed`, `conversion_requeued`, `conversion_stopped`, `conversion_cancelled` | info or error | `job`, `paste`, `name`, `to`, `err` |
| `worker_started`, `worker_stopping`, `worker_stopped`, `worker_heartbeat_failed` | info or warn | `worker`, `reason`, `err` |
