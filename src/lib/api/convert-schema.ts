// Request and response schemas of the conversion routes (paste#9, paste#37,
// paste#61). Imports only zod and other schema files.
import { z } from 'zod';
import { goOptString, goString } from './go-json';
import { formats, job, jobState, queue, queueRow, time } from './wire';

export { formats, job, jobState, queue };

/** POST /api/pastes/{id}/convert. With "to": a job converting `source` ("" = the paste's own file). Without: an H.264 copy of `name`. */
export const convertJson = z.object({
  name: goString(),
  source: goOptString(),
  to: goOptString(),
});

/** An H.264 copy as paste#9's API returns it. */
export const conversion = z.strictObject({
  name: z.string(),
  status: z.enum(['queued', 'running', 'done', 'failed']),
  progress: z.number(),
  output: z.strictObject({ name: z.string(), url: z.string() }),
  error: z.string().optional(),
  updated_at: time,
});


/** POST /api/pastes/{id}/convert answers a job when the request had "to", else an H.264 copy. */
export const conversionRequested = z.union([job, conversion]);

export const conversions = z.strictObject({ conversions: z.array(conversion), jobs: z.array(job) });


export type Conversion = z.output<typeof conversion>;
export type Job = z.output<typeof job>;
export type Formats = z.output<typeof formats>;
export type Queue = z.output<typeof queue>;
export type QueueRow = z.output<typeof queueRow>;
