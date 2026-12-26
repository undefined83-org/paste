# Upload failure diagnostics (#48)

The November 11 production failure is **not reproduced** from its original input,
which is unavailable. The AWS SDK's non-retryable streaming warning identifies a
failed streamed request, not the provider's reason. No production upload or bucket
operation was used for this investigation.

On base `2489dd7`, staged files already supply their byte length and Content-MD5,
and both flexible checksum settings are `WHEN_REQUIRED`. UTF-8 Markdown containing
accented, Hebrew, Japanese and emoji characters round-trips through the real SDK
and local `s3rver` over REST JSON, raw text, multipart and MCP at 44, 180224 and
2883584 bytes. This also spans the file stream's 64 KiB buffer. These probes pass
on the base implementation; they do not establish a production storage fix.

A local HTTP S3 endpoint refusing PutObject reproduces the SDK streaming warning
and REST 500. An empty XML Message becomes `UnknownError` with the locked SDK.
Injecting an exception with an empty message at the object-store seam reproduces
the empty MCP error. The underlying defects in the error path were:

- REST flattened exceptions to strings, discarding S3 status/code, and returned
  them without logging or a request ID.
- MCP copied `Error.message` directly into tool text, including empty messages.

`upload-errors.test.ts` fails six tests against the base implementation and passes
with this change. The S3 protocol tests pass with both implementations. MinIO was
attempted, but its container image could not be pulled; the existing npm S3 server
provided the real S3 protocol checks instead.

Handled API server errors now return generic JSON containing `error` and
`request_id`. Unexpected SvelteKit errors contain `message` and `request_id`.
MCP storage failures return `isError: true` and a receipt such as
`upload failed: storage error (request_id …)`. Validation errors retain their
existing messages. Existing conformance goldens are unchanged; the unit test
that expected the old detailed 500 body was updated deliberately.

An `error` line `request_failed` with the same `request_id` records `err` (the
error and its causes through `safeErr`: category, a known Node or database code,
errno, syscall, HTTP status; never a message or stack) and, when an S3 SDK error
is in the cause chain, `s3_status` (`$metadata.httpStatusCode`) and `s3_code`
(`Code` or the SDK error name when it is a known S3 code such as `AccessDenied`,
`NoSuchKey`, `BadDigest` or `SlowDown`, otherwise `other`). Causes survive REST's
persistence wrapper. SDK response bodies and headers, paste bodies and request
credentials are never logged. A recurrence can distinguish provider refusal
(status/code), checksum errors, timeouts and socket failures. See
[logging](logging.md).
