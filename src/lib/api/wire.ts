// Response schemas the browser parses (paste#61), in zod/mini so the convert
// pages ship about 7 KB of zod instead of 23 KB. paste-schema.ts and
// convert-schema.ts re-export them; the server and openapi.json use them from
// there like any other schema. Imports only zod/mini.
import * as z from 'zod/mini';

/** RFC 3339 in UTC with whole seconds, as the server writes every time. */
export const time = z.string().check(z.regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/));

export const visibility = z.enum(['public', 'unlisted', 'private']);
export const liveStatus = z.enum(['off', 'site_disabled', 'ready', 'not_html', 'too_large', 'unavailable']);

/** What is inside a video (paste#9). */
export const media = z.strictObject({
  video_codec: z.optional(z.string()),
  codecs: z.optional(z.string()),
  bit_depth: z.optional(z.number()),
  width: z.optional(z.number()),
  height: z.optional(z.number()),
  duration_sec: z.optional(z.number()),
  audio_codec: z.optional(z.string()),
  /** Set when many browsers cannot play this format: "HEVC 10-bit". */
  may_not_play_everywhere: z.optional(z.string()),
});

export const paste = z.strictObject({
  live: z.boolean(),
  live_status: liveStatus,
  id: z.string(),
  url: z.string(),
  raw_url: z.string(),
  kind: z.string(),
  filename: z.optional(z.string()),
  content_type: z.optional(z.string()),
  size: z.number().check(z.int()),
  language: z.optional(z.string()),
  visibility: z.optional(visibility),
  created_at: time,
  updated_at: z.optional(time),
  expires_at: z.optional(time),
  owner: z.optional(z.string()),
  /** Password protected (paste#13). */
  protected: z.boolean(),
  /** A generated passphrase, only in the create/update response that generated it. */
  password: z.optional(z.string()),
  /** Single-paste responses only, when the video was probed. */
  media: z.optional(media),
  /** Create/update responses only, when pre-upload secret redaction replaced one or more values (paste#76). */
  redactions_count: z.optional(z.number().check(z.int())),
  /** View limit (1..100), present when burn-after-reading / view-limit is enabled (paste#40). */
  max_views: z.optional(z.number().check(z.int())),
  /** Views left before deletion, present when max_views is set (paste#40). */
  views_remaining: z.optional(z.number().check(z.int())),
  /** True when the body is a browser-side AES-256-GCM ciphertext envelope (paste#40). */
  encrypted: z.optional(z.boolean()),
});

export const apiError = z.strictObject({ error: z.string(), request_id: z.optional(z.string()) });

export const jobState = z.enum(['queued', 'running', 'done', 'failed', 'cancelled']);

export const job = z.strictObject({
  id: z.string(),
  pasteId: z.string(),
  source: z.string(),
  to: z.string(),
  state: jobState,
  /** Place in the queue while queued, from 1. */
  position: z.optional(z.number().check(z.int())),
  /** 0 to 1. */
  progress: z.number(),
  etaSec: z.optional(z.number()),
  output: z.optional(
    z.strictObject({
      name: z.string(),
      size: z.number(),
      url: z.string(),
      width: z.optional(z.number()),
      height: z.optional(z.number()),
      durationSec: z.optional(z.number()),
    }),
  ),
  error: z.optional(z.string()),
});

const pair = z.strictObject({
  from: z.string(),
  to: z.string(),
  label: z.string(),
  ext: z.string(),
  mime: z.string(),
  lossy: z.boolean(),
  accept: z.array(z.string()),
  options: z.record(z.string(), z.union([z.number(), z.string(), z.boolean()])),
  predict: z.strictObject({ kind: z.enum(['browser-encode', 'bitrate']), kbps: z.optional(z.number()) }),
  caps: z.optional(z.strictObject({ maxSeconds: z.optional(z.number()), maxWidth: z.optional(z.number()) })),
});

export const formats = z.strictObject({
  categories: z.array(
    z.strictObject({
      id: z.enum(['image', 'audio', 'video']),
      caps: z.strictObject({ maxBytes: z.number(), maxPixels: z.optional(z.number()), maxSeconds: z.optional(z.number()) }),
      timeoutSec: z.number(),
      pairs: z.array(pair),
    }),
  ),
  maxUploadBytes: z.number(),
});

export const queueRow = z.strictObject({
  position: z.optional(z.number().check(z.int())),
  from: z.string(),
  to: z.string(),
  fileName: z.optional(z.string()),
  owner: z.optional(z.string()),
  progress: z.optional(z.number()),
  etaSec: z.optional(z.number()),
  endedState: z.optional(z.enum(['done', 'failed', 'cancelled'])),
  mine: z.boolean(),
  /** The caller's own jobs only. */
  jobId: z.optional(z.string()),
});

export const queue = z.strictObject({
  running: z.optional(queueRow),
  waiting: z.array(queueRow),
  ended: z.array(queueRow),
});

export type Paste = z.output<typeof paste>;
export type Job = z.output<typeof job>;
export type Formats = z.output<typeof formats>;
export type Queue = z.output<typeof queue>;
export type QueueRow = z.output<typeof queueRow>;
