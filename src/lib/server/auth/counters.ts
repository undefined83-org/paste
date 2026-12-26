// One process-wide set of PII-free auth outcome counts (paste-auth#8),
// served at GET /healthz/auth. Counts reset when the process restarts.
import { authCounters } from '@paste/auth';

export const counters = authCounters();
