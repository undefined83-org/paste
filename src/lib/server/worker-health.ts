// The paste-worker container's health signal (paste#38): the worker rewrites a heartbeat file
// in /tmp every few seconds, after recording itself in the database; `paste-worker health`
// (the exec probe) checks the file is fresh. No HTTP port. Imports nothing heavy, so the probe
// starts fast.
import fs from 'node:fs';
export { workerHeartbeatFile as heartbeatFile } from './config';

/** How old the heartbeat may be before the probe fails. */
export const HEALTH_MAX_AGE_MS = 60_000;

/** '' = healthy, else why not. */
export function checkHealth(file: string, maxAgeMs = HEALTH_MAX_AGE_MS, now = Date.now()): string {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return `no heartbeat at ${file}`;
  }
  const age = now - st.mtimeMs;
  return age > maxAgeMs ? `heartbeat is ${Math.round(age / 1000)} s old (limit ${Math.round(maxAgeMs / 1000)} s)` : '';
}
