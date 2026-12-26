// Request and response schemas of the paste routes (paste#61, skill
// app-server-contract). The routes decode and parse bodies with these and
// build responses of these types; scripts/openapi.mjs publishes them as
// openapi.json. Imports only zod and other schema files.
import { z } from 'zod';
import { goBool, goOptBool, goOptInt, goOptString, goString } from './go-json';
import { apiError, liveStatus, media, paste, time, visibility } from './wire';

export { apiError, liveStatus, media, paste, time, visibility };


export const pasteList = z.strictObject({ pastes: z.array(paste) });
export const searchResult = z.strictObject({ pastes: z.array(paste), query: z.string() });

/** POST /api/pastes with Content-Type application/json. */
export const createPasteJson = z.object({
  type: goString(),
  content: goString(),
  /** "base64" when content is standard base64. */
  encoding: goString(),
  filename: goString(),
  language: goString(),
  visibility: goString(),
  slug: goString(),
  expires_in: goString(),
  password: goString(),
  generate_password: goBool(),
  live: goBool(),
  /** Optional view limit (1..100); deletes permanently once reached (paste#40). */
  max_views: goOptInt(),
  /** True when content is browser-encrypted AES-256-GCM JSON envelope (paste#40). */
  encrypted: goBool(),
});

/** POST /api/pastes with Content-Type multipart/form-data: every field is a form value. */
export const createPasteMultipart = z.object({
  file: z.string().optional().meta({ format: 'binary' }),
  content: z.string().optional(),
  type: z.string().optional(),
  filename: z.string().optional(),
  language: z.string().optional(),
  visibility: z.string().optional(),
  slug: z.string().optional(),
  expires_in: z.string().optional(),
  password: z.string().optional(),
  generate_password: z.string().optional(),
  live: z.string().optional(),
  /** "h264" queues a conversion of a video upload. */
  convert: z.string().optional(),
  /** Optional view limit (1..100); deletes permanently once reached (paste#40). */
  max_views: z.string().optional(),
  /** True when content is browser-encrypted AES-256-GCM JSON envelope (paste#40). */
  encrypted: z.string().optional(),
});

/** Query of POST /api/pastes with a raw text/plain body. */
export const createPasteTextQuery = z.object({
  expires_in: z.string().optional(),
  visibility: z.string().optional(),
  language: z.string().optional(),
  filename: z.string().optional(),
  slug: z.string().optional(),
  generate_password: z.string().optional(),
  max_views: z.string().optional(),
  encrypted: z.string().optional(),
});

/** PATCH /api/pastes/{id}: absent or null leaves a field unchanged. */
export const updatePasteJson = z.object({
  content: goOptString(),
  filename: goOptString(),
  language: goOptString(),
  visibility: goOptString(),
  expires_in: goOptString(),
  /** "" removes the password. */
  password: goOptString(),
  generate_password: goBool(),
  live: goOptBool(),
});

export const listPastesQuery = z.object({
  limit: z.string().optional(),
  offset: z.string().optional(),
  visibility: z.string().optional(),
  /** "public": the public feed; "all": drop the owner filter. */
  scope: z.string().optional(),
});

export const searchQuery = z.object({
  q: z.string().optional(),
  limit: z.string().optional(),
});

export const me = z.strictObject({
  authenticated: z.boolean(),
  username: z.string().optional(),
  name: z.string().optional(),
  email: z.string().optional(),
  avatar_url: z.string().optional(),
  is_admin: z.boolean().optional(),
});

/** A file attached to a paste. */
export const attachment = z.strictObject({
  name: z.string(),
  url: z.string(),
  content_type: z.string().optional(),
  size: z.number().int(),
  sha256: z.string(),
  created_at: time,
  /** Upload responses only, when pre-upload secret redaction replaced one or more values (paste#76). */
  redactions_count: z.number().int().optional(),
});

export const attachmentList = z.strictObject({ attachments: z.array(attachment) });

/** POST /api/pastes/{id}/files: the file, and optionally its name (else the file's own). */
export const addAttachmentMultipart = z.object({
  file: z.string().meta({ format: 'binary' }),
  name: z.string().optional(),
});

/** GET /api/pastes/{id}/rendered: a Markdown paste as HTML. */
export const rendered = z.strictObject({ html: z.string() });

export const updateMeJson = z.object({ name: goString() });

/** Every JSON error body. A 500 or 503 also names the request for the logs. */

export type Paste = z.output<typeof paste>;
export type Media = z.output<typeof media>;
export type Me = z.output<typeof me>;
export type Attachment = z.output<typeof attachment>;
export type LiveStatus = z.output<typeof liveStatus>;
