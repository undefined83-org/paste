// The conversion service as the convert pages see it (paste#42, backend paste#37). Thin and
// typed: every call is one fetch, every refusal a ConvertError carrying the status, so the page
// maps 413 / 415 / 429 to its refused-size, refused-type and queue-full states. The server load
// passes its own `fetch` (SvelteKit's, which keeps the session cookie); the browser uses the
// global one. Tests mock at that boundary.

import * as z from 'zod/mini';
import { apiError, formats, job, paste, queue, type Formats, type Job, type Queue, type QueueRow } from '#lib/api/wire.ts';

// Types are the server's own response schemas (paste#61), so a field the
// server renames or drops fails the type check here, not on a user's screen.
export type { Formats, Job, Queue, QueueRow };
export type FormatCategory = Formats['categories'][number];
export type Category = FormatCategory['id'];
export type Caps = FormatCategory['caps'];
export type Pair = FormatCategory['pairs'][number];
export type Predict = Pair['predict'];
export type JobState = Job['state'];
export type JobOutput = NonNullable<Job['output']>;
export type Created = Pick<z.output<typeof paste>, 'id'>;

export class ConvertError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type Fetch = typeof fetch;

/** The answer parsed with the operation's response schema; a refusal throws ConvertError. */
async function json<S extends z.ZodMiniType>(res: Response, schema: S): Promise<z.output<S>> {
  await refused(res);
  return z.parse(schema, await res.json());
}

/** Throws ConvertError for a non-2xx answer, with the server's message when it sent one. */
async function refused(res: Response): Promise<void> {
  if (res.ok) return;
  let msg = res.statusText || `HTTP ${res.status}`;
  try {
    const b = z.safeParse(apiError, await res.json());
    if (b.success && b.data.error) msg = b.data.error;
  } catch {
    /* not JSON */
  }
  throw new ConvertError(res.status, msg);
}

const jsonHeaders = { 'Content-Type': 'application/json', Accept: 'application/json' };

export async function getFormats(f: Fetch = fetch): Promise<Formats> {
  return json(await f('/api/convert/formats', { headers: { Accept: 'application/json' } }), formats);
}

export async function getQueue(f: Fetch = fetch, signal?: AbortSignal): Promise<Queue> {
  return json(await f('/api/convert/queue', { headers: { Accept: 'application/json' }, signal }), queue);
}

/** Uploads the file as a new paste (multipart create), chosen visibility, default expiry. */
export async function createPaste(file: Blob, name: string, visibility: string, f: Fetch = fetch): Promise<Created> {
  const fd = new FormData();
  fd.append('visibility', visibility);
  fd.append('file', file, name);
  return json(await f('/api/pastes', { method: 'POST', body: fd, headers: { Accept: 'application/json' } }), paste);
}

/** Queues a conversion of one of the paste's files ('' = the paste's own bytes). 202 → the job. */
export async function startConvert(pasteId: string, source: string, to: string, f: Fetch = fetch): Promise<Job> {
  return json(
    await f(`/api/pastes/${encodeURIComponent(pasteId)}/convert`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ source, to }) }),
    job,
  );
}

export async function getJob(id: string, f: Fetch = fetch, signal?: AbortSignal): Promise<Job> {
  return json(await f(`/api/convert/jobs/${encodeURIComponent(id)}`, { headers: { Accept: 'application/json' }, signal }), job);
}

export async function cancelJob(id: string, f: Fetch = fetch): Promise<void> {
  const res = await f(`/api/convert/jobs/${encodeURIComponent(id)}`, { method: 'DELETE', headers: { Accept: 'application/json' } });
  if (res.status !== 404) await refused(res);
}
