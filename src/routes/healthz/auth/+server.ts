// GET /healthz/auth — PII-free sign-in and session outcome counts since the
// process started (paste-auth#8). No identities, tokens or addresses.
import { countersResponse, toWebResponse } from '@paste/auth';
import { version } from '$app/env';
import type { RequestHandler } from './$types';
import { counters } from '#lib/server/auth/counters.ts';

export const GET: RequestHandler = () => toWebResponse(countersResponse(counters, { revision: version }));
