---
title: Monitoring
description: Health endpoints and the log events worth watching.
sidebar:
  order: 4
---

## Health

| Endpoint | Answers |
|---|---|
| `GET /healthz` | `ok` while the process runs; touches no storage (liveness) |
| `GET /readyz` | `ok` when SQLite and the content directories can be read, else 503 |
| `paste-worker health` | exit 0 while the worker's heartbeat file is under 60 s old |

## Logs

The server and the worker write one JSON object per line to stdout, with `level`, `time`,
`service` (`paste`) and `msg` (a fixed event name); lines written while handling a request
add its `request_id`. The worker adds `process: "worker"`. The `paste-admin` and
`verify-restore` commands log to stderr. Errors carry `err` with a category and a known code, never a message or
stack. Tokens, passwords, secrets and authorization headers are written as `[redacted]`.

| Event | Level | Means |
|---|---|---|
| `request` | info | one per request: method, path, status, duration |
| `request_failed` | error | a server error; S3 failures add `s3_status` and `s3_code` |
| `startup_failed`, `worker_start_failed` | fatal | bad configuration; `config_key` names it |
| `object_rows_without_s3_settings` | warn | rows in the bucket that answer 503 |
| `object_delete_failed_orphaned` | warn | an object stayed in the bucket after its row went |
| `sign_in_failed` | error | a GitLab sign-in could not finish |
| `purge_failed` | error | expired pastes could not be deleted |
| `conversion_failed` | error | a conversion job failed |
| `worker_heartbeat_failed` | warn | the worker could not record itself |
| `metrics_listening` | info | private Prometheus `/metrics` listener bound on `METRICS_PORT` |
| `metrics_render_failed` | warn | computing `/metrics` failed; response fell back to `paste_up 0` |

## Metrics

When `METRICS_PORT` is set (`9464` in production), Paste serves bounded Prometheus `0.0.4` text metrics on `GET /metrics` over a dedicated private HTTP listener (never exposed on the public ingress port). All labels have fixed cardinality; no paste IDs, filenames, or user names appear in metric labels.

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `paste_up` | gauge | none | `1` when SQLite and storage directories pass readiness, `0` otherwise |
| `paste_items` | gauge | `kind` (`text`, `image`, `video`, `file`) | active (non-expired) pastes per kind |
| `paste_storage_bytes` | gauge | `storage` (`fs`, `s3`) | active paste and attachment bytes per storage backend |
| `paste_conversions` | gauge | `status` (`queued`, `running`, `done`, `failed`, `cancelled`) | conversion jobs per status |
| `paste_http_requests_total` | counter | `status_class` (`2xx`, `3xx`, `4xx`, `5xx`) | HTTP requests served since process start |
| `paste_secret_redactions_total` | counter | none | high-confidence secrets scrubbed before persistence since process start |

A 500 or 503 answer includes its `request_id`; search the logs for it. Status and incidents are
published on [status.example.org](https://status.example.org).
