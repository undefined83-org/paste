// paste-worker: the conversion worker (paste#38). Logic lives in src/lib/server/worker.ts.
//
//   paste-worker          run the conversion queue until SIGTERM
//   paste-worker health   exit 0 if the heartbeat file is fresh (the container's exec probe)
//
// Built with the app: `npm run build` bundles it to build/scripts/worker.js
// (vite.scripts.config.ts). In the container it is on PATH as `paste-worker`. The worker
// itself is loaded only when it runs, so the probe starts without the storage modules.
import { HEALTH_MAX_AGE_MS, checkHealth, heartbeatFile } from '../src/lib/server/worker-health';

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'health') {
  const flag = rest.find((a) => a.startsWith('--max-age='));
  const maxAge = flag ? Number(flag.slice('--max-age='.length)) * 1000 : HEALTH_MAX_AGE_MS;
  const why = Number.isFinite(maxAge) && maxAge > 0 ? checkHealth(heartbeatFile(), maxAge) : 'usage: paste-worker health [--max-age=SECONDS]';
  if (why) process.stderr.write(`paste-worker: unhealthy: ${why}\n`);
  process.exit(why ? 1 : 0);
} else if (cmd === undefined || cmd === 'run') {
  const { runWorkerProcess } = await import('../src/lib/server/worker');
  await runWorkerProcess();
} else {
  process.stderr.write('usage: paste-worker [run | health [--max-age=SECONDS]]\n');
  process.exit(2);
}
