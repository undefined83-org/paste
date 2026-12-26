// The conversion worker (paste#38): `paste-worker`, a second container in the paste pod.
//
// It opens the same SQLite file and object store as the web container (same /data volume, same
// node: SQLite is never shared across pods) and runs the conversion queue there: claim, lease,
// renew, run ffmpeg, finish. Its own CPU and memory limits keep a long video from slowing or
// OOM-killing the web process, which (CONVERT_MODE=worker) only queues, cancels and reports.
//
// On start it sweeps its scratch directory, fails jobs whose worker went away and runs what is
// queued. It records itself in `convert_workers` (its ffmpeg's capabilities and its memory
// budget, read from this container's own cgroup) and rewrites a heartbeat file every few
// seconds for the exec probe. On SIGTERM it stops claiming, kills the running ffmpeg, puts that
// job back in the queue at its old place, removes its row and exits 0. Logs are JSON lines, as
// the server's.
import fs from 'node:fs';
import writeFileAtomic from 'write-file-atomic';
import { configKey, loadWorkerConfig } from './config';
import { Converter, capsToJSON, formatCapabilities, memoryBudget } from './convert';
import { probeVideo } from './media';
import { objectStoreFor } from './objectstore';
import { Store } from './storage';
import { createLog, type Log } from './logging';
import { WORKER_FRESH_MS } from './storage/store';

type Env = Record<string, string | undefined>;
/** The worker's lines carry process: "worker" next to the web's. */
const workerLog = createLog(process.stdout, { process: 'worker' });

export interface WorkerOpts {
  log?: Log;
  /** How often the worker records itself and rewrites the heartbeat file (WORKER_HEARTBEAT_MS, default 10 s). */
  heartbeatMs?: number;
  /** How often an idle worker looks for queued jobs (default 1 s). */
  pollMs?: number;
  /** How long SIGTERM waits for the running job to stop (default 20 s, inside Kubernetes' 30 s grace). */
  graceMs?: number;
}

export interface Worker {
  converter: Converter;
  store: Store;
  /** Stops cleanly; resolves when the store is closed. Idempotent. */
  stop(reason?: string): Promise<void>;
}

/** Starts the worker in this process. Throws on a configuration error. */
export async function startWorker(env?: Env, opts: WorkerOpts = {}): Promise<Worker> {
  const log = opts.log ?? workerLog;
  const { config, heartbeatMs, heartbeatFile: file, purgeOff: drill } = loadWorkerConfig(env, { heartbeatMs: opts.heartbeatMs });
  // The web counts a worker as up only if it was seen within WORKER_FRESH_MS (60 s).
  if (heartbeatMs > WORKER_FRESH_MS / 3) throw new Error(`WORKER_HEARTBEAT_MS must be at most ${WORKER_FRESH_MS / 3}`);
  const graceMs = opts.graceMs ?? 20_000;

  const store = Store.open(config.dataDir, {
    objects: objectStoreFor(config),
    writeToObjects: config.objectStore === 's3',
    log,
    probe: probeVideo,
  });
  // memoryBudget reads this container's cgroup: the worker's own limit, less the worker's RSS.
  const converter = new Converter(store, log, () => memoryBudget(), { pollMs: opts.pollMs ?? 1_000, maxOutputBytes: config.convertOutputMaxBytes });
  const caps = capsToJSON(await formatCapabilities());

  const beat = () => {
    try {
      store.heartbeatWorker(converter.workerId, caps, memoryBudget());
      // Only after the database took the write: a worker that can't reach it is not healthy.
      // Atomic replace (skill state-files) prevents truncated heartbeats on crash or ENOSPC.
      writeFileAtomic.sync(file, `${converter.workerId} ${new Date().toISOString()}\n`);
    } catch (e) {
      log.warn({ err: e }, 'worker_heartbeat_failed');
    }
  };
  beat();
  const timer = setInterval(beat, heartbeatMs);

  // PASTE_PURGE=off: a copy started for a restore drill must not write to the live bucket, so
  // it runs nothing (as the web process skips its resume).
  if (drill) log.info({ reason: 'PASTE_PURGE=off' }, 'worker_conversions_disabled');
  else converter.resume();
  log.info({
    worker: converter.workerId, data_dir: config.dataDir, heartbeat: file, memory_budget: memoryBudget(),
    encoders: (JSON.parse(caps) as { encoders: string[] }).encoders.length,
  }, 'worker_started');

  let stopping: Promise<void> | null = null;
  const stop = (reason = 'stop') => {
    stopping ??= (async () => {
      log.info({ reason }, 'worker_stopping');
      clearInterval(timer);
      const clean = await converter.shutdown(graceMs);
      // Its lease runs out instead.
      if (!clean) log.warn({ grace_ms: graceMs }, 'worker_job_did_not_stop');
      try {
        store.removeWorker(converter.workerId);
      } catch {
        /* closed */
      }
      fs.rmSync(file, { force: true });
      store.close();
      log.info({ worker: converter.workerId }, 'worker_stopped');
    })();
    return stopping;
  };
  return { converter, store, stop };
}

/** The process entry: starts the worker and stops it on SIGTERM/SIGINT. */
export async function runWorkerProcess(env?: Env): Promise<void> {
  let w: Worker;
  try {
    w = await startWorker(env);
  } catch (e) {
    workerLog.fatal({ err: e, config_key: configKey(e) }, 'worker_start_failed');
    process.exit(1);
  }
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.once(sig, () => {
      w.stop(sig).then(
        () => process.exit(0),
        (e) => {
          workerLog.error({ err: e }, 'worker_stop_failed');
          process.exit(1);
        },
      );
    });
  }
}
