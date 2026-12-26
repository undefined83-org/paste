// paste#38: the conversion worker. One web-like process (this one, CONVERT_MODE=worker) and the
// bundled `paste-worker` (build/scripts/worker.js, built here from scripts/worker.ts) share one
// SQLite file, as the two containers of the paste pod do. Fake ffmpeg scripts log every run, so
// the tests can tell which process started one.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { callPipeline, newTestApp } from '../../../test/helpers';
import { Converter, ConvertError, WORKER_OFFLINE, capsFromJSON, capsToJSON, publishedByWorker, runFfmpeg, setConvertTools, setFormatCapabilities } from './convert';
import { NO_CAPS, buildRegistry, type FfmpegCaps } from './convert-formats';
import { Store } from './storage';
import { checkHealth } from './worker-health';
import { startWorker } from './worker';
import { createLog } from './logging';

const repo = fileURLToPath(new URL('../../..', import.meta.url));

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
async function until<T>(f: () => T | undefined | null | false, ms: number, what: string): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * A fake ffmpeg that appends "<pid> <args>" to `log` for every run. It answers the capability
 * probe with one encoder; it copies "A-" + the input to the output, unless the input starts
 * with "S" (slow): then it writes its pid to `log`.slow and sleeps a minute as that same pid.
 * Its ffprobe answers "bt709", unless the file starts with "P" (probe hangs): then it writes
 * its pid to `log`.probe and sleeps a minute, ignoring SIGTERM. Each process gets a directory of its own.
 */
function fakeFfmpeg(dir: string, log: string): { ffmpeg: string; ffprobe: string } {
  fs.mkdirSync(dir, { recursive: true });
  const ffmpeg = path.join(dir, 'ffmpeg');
  fs.writeFileSync(ffmpeg, `#!/bin/sh
echo "$$ $*" >> '${log}'
case "$*" in
  *-encoders*) printf 'Encoders:\\n ------\\n V....D libx264              H.264\\n'; exit 0;;
  *-version*|*-decoders*|*-muxers*|*-demuxers*) exit 0;;
esac
for a in "$@"; do out="$a"; done
prev=""; for a in "$@"; do if [ "$prev" = "-i" ]; then in="$a"; fi; prev="$a"; done
if [ "$(head -c 1 "$in")" = "S" ]; then echo $$ > '${log}.slow'; exec sleep 60; fi
printf 'out_time_us=1000000\\nprogress=continue\\n'
{ printf 'A-'; cat "$in"; } > "$out"
printf 'progress=end\\n'
`);
  fs.chmodSync(ffmpeg, 0o755);
  const ffprobe = path.join(dir, 'ffprobe');
  fs.writeFileSync(ffprobe, `#!/bin/sh
for a in "$@"; do f="$a"; done
if [ "$(head -c 1 "$f")" = "P" ]; then trap '' TERM; echo $$ > '${log}.probe'; exec sleep 60; fi
echo bt709
`);
  fs.chmodSync(ffprobe, 0o755);
  return { ffmpeg, ffprobe };
}

async function videoPaste(s: Store, id: string, bytes: string): Promise<void> {
  const w = await s.writePasteBytes(id, 'video', Buffer.from(bytes));
  s.createPaste({
    id, kind: 'video', filename: 'clip.mov', contentType: 'video/quicktime', size: w.size, blobRef: w.ref, storage: w.storage,
    language: '', visibility: 'unlisted', ownerId: 'u1', ownerName: 'alice', createdAt: new Date(), updatedAt: null, expiresAt: null,
    passwordHash: '', passwordGenerated: false,
  });
}
async function readAttachment(s: Store, id: string, name: string): Promise<string> {
  const { open } = s.openAttachmentContent(id, name);
  return Buffer.from(await new Response(await open()).arrayBuffer()).toString();
}
const ranFfmpeg = (log: string) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);

const CAPS: FfmpegCaps = {
  version: [7, 1], encoders: new Set(['libx264', 'libmp3lame', 'aac']), decoders: new Set(['h264', 'hevc', 'mp3']),
  muxers: new Set(['mp4', 'mp3']), demuxers: new Set(['mov,mp4,m4a,3gp,3g2,mj2', 'mp3']), avifRoundTrip: false,
};

describe('what the worker publishes', () => {
  it('capabilities survive the database as JSON; junk reads as no ffmpeg', () => {
    expect(capsFromJSON(capsToJSON(CAPS))).toEqual(CAPS);
    expect(capsFromJSON('not json')).toEqual(NO_CAPS);
    expect(capsFromJSON('{"version":"7","encoders":[1,"x"]}')).toMatchObject({ version: null, encoders: new Set(['x']) });
  });

  it('the web reads the latest worker\'s formats and budget; none = nothing offered, no memory check', async () => {
    const s = Store.open(tmp('paste-worker-pub-'));
    cleanups.push(() => s.close());
    const w = publishedByWorker(s);
    expect(await w.formats()).toEqual(buildRegistry(NO_CAPS));
    expect(w.budget()).toBeNull();
    s.heartbeatWorker('old', capsToJSON(NO_CAPS), 1, Date.now() - 1000);
    s.heartbeatWorker('new', capsToJSON(CAPS), 300e6);
    expect(await w.formats()).toEqual(buildRegistry(CAPS));
    expect(w.budget()).toBe(300e6);
    s.removeWorker('new');
    expect(w.budget()).toBe(1);
    // Rows of workers that were killed go after an hour.
    s.heartbeatWorker('new', capsToJSON(CAPS), null, Date.now() + 61 * 60_000);
    expect(s.latestWorker(Date.now() + 61 * 60_000)).toMatchObject({ workerId: 'new', memoryBudget: null });
    s.removeWorker('new');
    expect(s.latestWorker()).toBeNull();
  });

  it('a killed worker\'s row stops counting after a minute; removing a newer row does not bring back a dead one', async () => {
    const s = Store.open(tmp('paste-worker-fresh-'));
    cleanups.push(() => s.close());
    const w = publishedByWorker(s);
    const now = Date.now();
    // Killed a day ago: its row is still there (the prune runs on a heartbeat), and says nothing.
    s.heartbeatWorker('dead', capsToJSON(CAPS), 300e6, now - 24 * 3600_000);
    expect(s.latestWorker()).toBeNull();
    expect(await w.formats()).toEqual(buildRegistry(NO_CAPS));
    expect(w.budget()).toBeNull();
    expect(w.unavailable()).toBe(WORKER_OFFLINE);
    // Seen 59 s ago: up. 61 s ago: not.
    s.heartbeatWorker('live', capsToJSON(CAPS), 200e6, now - 59_000);
    expect(s.latestWorker(now)).toMatchObject({ workerId: 'live' });
    expect(s.latestWorker(now + 2_000)).toBeNull();
    // A stopped worker removes its row; the dead one behind it stays unseen.
    s.removeWorker('live');
    s.heartbeatWorker('dead', capsToJSON(CAPS), 300e6, now - 2 * 60_000);
    expect(s.latestWorker()).toBeNull();
    expect(w.unavailable()).toBe(WORKER_OFFLINE);
  });
});

describe('the store\'s hand-over between processes', () => {
  it('jobHeld follows the lease; releaseJob puts a held job back at its old place', async () => {
    const s = Store.open(tmp('paste-worker-store-'));
    cleanups.push(() => s.close());
    await videoPaste(s, 'vid00001', 'H-video');
    await videoPaste(s, 'vid00002', 'H-video');
    const conv = new Converter(s, undefined, () => null, { runJobs: false });
    const first = conv.request('vid00001', '');
    const second = conv.request('vid00002', '');
    const job = s.claimNextJob('w1', 60_000)!;
    expect(job.id).toBe(first.id);
    expect(s.jobHeld(job.id, 'w1')).toBe(true);
    expect(s.jobHeld(job.id, 'w2')).toBe(false);
    expect(s.releaseJob(job.id, 'w2')).toBe(false);
    expect(s.releaseJob(job.id, 'w1')).toBe(true);
    expect(s.getJob(job.id)).toMatchObject({ status: 'queued', progress: 0, leaseOwner: null, queuedAt: first.queuedAt });
    expect(s.queuePosition(first.id)).toBe(1);
    expect(s.queuePosition(second.id)).toBe(2);
    // A cancelled job is not put back.
    s.claimNextJob('w1', 60_000);
    expect(s.cancelJob(first.id)).toBe(true);
    expect(s.jobHeld(first.id, 'w1')).toBe(false);
    expect(s.releaseJob(first.id, 'w1')).toBe(false);
    expect(s.getJob(first.id)!.status).toBe('cancelled');
  });
});

describe('CONVERT_MODE=worker in the web process', () => {
  it('queues, reports and cancels, and never starts ffmpeg: not to convert, not to ask what it can do', async () => {
    const d = tmp('paste-web-fake-');
    const log = path.join(d, 'web-ffmpeg.log');
    const t = fakeFfmpeg(d, log);
    setConvertTools(t.ffmpeg, t.ffprobe);
    cleanups.push(() => setFormatCapabilities(null));
    const scratch = tmp('paste-web-scratch-');
    const stale = path.join(scratch, 'job-999999-stale-x');
    fs.mkdirSync(stale);
    process.env.CONVERT_SCRATCH_DIR = scratch;
    cleanups.push(() => delete process.env.CONVERT_SCRATCH_DIR);

    const a = newTestApp({ convertMode: 'worker' });
    expect(a.converter.runsJobs).toBe(false);
    await videoPaste(a.store, 'vid00001', 'H-video');
    a.converter.resume();
    const job = a.converter.request('vid00001', '');
    a.converter.kick();
    await new Promise((r) => setTimeout(r, 300));
    expect(a.store.getJob(job.id)!.status).toBe('queued');
    // The formats are the worker's; with none up yet, nothing is offered and a new format
    // conversion is refused as paused (503), while the queued job waits.
    const published = (reg: ReturnType<typeof buildRegistry>) => JSON.parse(JSON.stringify({ ...reg, maxUploadBytes: a.config.maxBody }));
    let formats = (await (await callPipeline('GET', '/api/convert/formats')).json()) as { categories: unknown[] };
    expect(formats).toEqual(published(buildRegistry(NO_CAPS)));
    const offline = await a.converter.submit({ pasteId: 'vid00001', source: '', to: 'h264', ownerId: 'u1' }).catch((e: unknown) => e);
    expect(offline).toBeInstanceOf(ConvertError);
    expect(offline).toMatchObject({ status: 503, message: WORKER_OFFLINE });
    expect(a.store.getJob(job.id)!.status).toBe('queued');
    // A worker dead for two minutes changes nothing; a live one is used.
    a.store.heartbeatWorker('dead', capsToJSON(CAPS), null, Date.now() - 2 * 60_000);
    formats = (await (await callPipeline('GET', '/api/convert/formats')).json()) as { categories: unknown[] };
    expect(formats).toEqual(published(buildRegistry(NO_CAPS)));
    a.store.heartbeatWorker('w1', capsToJSON(CAPS), null);
    formats = (await (await callPipeline('GET', '/api/convert/formats')).json()) as { categories: unknown[] };
    expect(formats).toEqual(published(buildRegistry(CAPS)));
    expect(a.converter.cancel(job.id)).toBe(true);
    a.converter.stop();
    expect(ranFfmpeg(log)).toEqual([]);
    // The worker container sweeps its own scratch, not the web.
    expect(fs.existsSync(stale)).toBe(true);
  });
});

describe('the worker in this process', () => {
  it('shutdown kills ffmpeg, puts the job back in the queue, removes its row and heartbeat', async () => {
    const d = tmp('paste-worker-inproc-');
    const log = path.join(d, 'ffmpeg.log');
    const t = fakeFfmpeg(d, log);
    setConvertTools(t.ffmpeg, t.ffprobe);
    cleanups.push(() => setFormatCapabilities(null));
    process.env.CONVERT_SCRATCH_DIR = path.join(d, 'scratch');
    cleanups.push(() => delete process.env.CONVERT_SCRATCH_DIR);
    const dataDir = path.join(d, 'data');
    const web = Store.open(dataDir);
    cleanups.push(() => web.close());
    await videoPaste(web, 'vid00001', 'S-slow');
    const queued = new Converter(web, undefined, () => null, { runJobs: false }).request('vid00001', '');

    const lines: string[] = [];
    const hb = path.join(d, 'alive');
    const w = await startWorker({ DATA_DIR: dataDir, WORKER_HEARTBEAT_FILE: hb }, { log: createLog({ write: (s: string) => void lines.push(JSON.parse(s).msg) }), heartbeatMs: 50, pollMs: 50 });
    expect(checkHealth(hb)).toBe('');
    expect(JSON.parse(web.latestWorker()!.caps).encoders).toEqual(['libx264']);
    const pid = Number(await until(() => fs.existsSync(`${log}.slow`) && fs.readFileSync(`${log}.slow`, 'utf8').trim(), 5000, 'ffmpeg'));
    expect(web.getJob(queued.id)).toMatchObject({ status: 'running', leaseOwner: w.converter.workerId });
    await w.stop('test');
    expect(alive(pid)).toBe(false);
    expect(web.getJob(queued.id)).toMatchObject({ status: 'queued', leaseOwner: null, queuedAt: queued.queuedAt });
    expect(web.latestWorker()).toBeNull();
    expect(fs.existsSync(hb)).toBe(false);
    expect(checkHealth(hb)).toMatch(/no heartbeat/);
    expect(lines).toContain('conversion_requeued');
    expect(fs.readdirSync(path.join(d, 'scratch'))).toEqual([]);
  });

  it('the health check fails on a stale heartbeat', () => {
    const f = path.join(tmp('paste-health-'), 'alive');
    fs.writeFileSync(f, 'x');
    expect(checkHealth(f)).toBe('');
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(f, old, old);
    expect(checkHealth(f)).toMatch(/heartbeat is 12\d s old \(limit 60 s\)/);
    expect(checkHealth(f, 300_000)).toBe('');
  });
});

describe('two processes on one database: the web and the bundled paste-worker', () => {
  let outDir = '';
  let workerJs = '';
  beforeAll(async () => {
    // Inside the repo, so the bundle's external imports (better-sqlite3) resolve.
    fs.mkdirSync(path.join(repo, 'node_modules', '.cache'), { recursive: true });
    outDir = fs.mkdtempSync(path.join(repo, 'node_modules', '.cache', 'paste-worker-test-'));
    const { build } = await import('vite');
    await build({
      configFile: path.join(repo, 'vite.scripts.config.ts'),
      root: repo,
      logLevel: 'silent',
      build: { outDir, emptyOutDir: true },
    });
    workerJs = path.join(outDir, 'worker.js');
  }, 120_000);
  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  interface Proc {
    child: ChildProcess;
    logs: { msg: string; [k: string]: unknown }[];
    exited: Promise<number | null>;
  }
  function env(d: string): Record<string, string> {
    const t = fakeFfmpeg(path.join(d, 'worker-tools'), path.join(d, 'worker-ffmpeg.log'));
    return {
      PATH: process.env.PATH ?? '', DATA_DIR: path.join(d, 'data'), FFMPEG_PATH: t.ffmpeg, FFPROBE_PATH: t.ffprobe,
      CONVERT_SCRATCH_DIR: path.join(d, 'scratch'), WORKER_HEARTBEAT_FILE: path.join(d, 'alive'), WORKER_HEARTBEAT_MS: '100',
    };
  }
  function startProc(e: Record<string, string>): Proc {
    const child = spawn(process.execPath, [workerJs], { env: e, stdio: ['ignore', 'pipe', 'pipe'] });
    const logs: Proc['logs'] = [];
    let buf = '';
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (s: string) => {
      buf += s;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        logs.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
      }
    });
    const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
    cleanups.push(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });
    return { child, logs, exited };
  }
  /** The web side: this process, CONVERT_MODE=worker, its own logging fake ffmpeg. */
  function webApp(d: string) {
    const log = path.join(d, 'web-ffmpeg.log');
    const t = fakeFfmpeg(path.join(d, 'web-tools'), log);
    setConvertTools(t.ffmpeg, t.ffprobe);
    cleanups.push(() => setFormatCapabilities(null));
    return { a: newTestApp({ convertMode: 'worker', dataDir: path.join(d, 'data') }), log };
  }
  const started = (p: Proc) => until(() => p.logs.some((l) => l.msg === 'worker_started'), 10_000, 'the worker to start');

  it('the two processes\' ffmpeg logs are apart: an ffmpeg the web starts shows in its log, not the worker\'s', async () => {
    // Guards the "web never starts ffmpeg" checks below: they read the web's log, so it must be
    // the log the web's ffmpeg writes, even after the worker's tools are set up.
    const d = tmp('paste-2proc-');
    const { log } = webApp(d);
    env(d);
    await runFfmpeg(['-i', '/dev/null', path.join(d, 'out')], undefined, () => {}).catch(() => {});
    expect(ranFfmpeg(log)).toHaveLength(1);
    expect(ranFfmpeg(path.join(d, 'worker-ffmpeg.log'))).toEqual([]);
  });

  it('a job the web queues runs in the worker; the web never starts ffmpeg', async () => {
    const d = tmp('paste-2proc-');
    const { a, log } = webApp(d);
    await videoPaste(a.store, 'vid00001', 'H-video');
    const e = env(d);
    const w = startProc(e);
    await started(w);
    expect(spawnSync(process.execPath, [workerJs, 'health'], { env: e }).status).toBe(0);
    // The web's formats are what the worker's ffmpeg reported.
    expect(JSON.parse(a.store.latestWorker()!.caps).encoders).toEqual(['libx264']);
    expect((await a.converter.formats()).categories).toEqual(buildRegistry(capsFromJSON(a.store.latestWorker()!.caps)).categories);

    const job = a.converter.request('vid00001', '');
    const done = await until(() => {
      const j = a.store.getJob(job.id)!;
      return j.status === 'done' || j.status === 'failed' ? j : null;
    }, 10_000, 'the job to finish');
    expect(done).toMatchObject({ status: 'done', progress: 100 });
    expect(await readAttachment(a.store, 'vid00001', 'clip.h264.mp4')).toBe('A-H-video');
    expect(ranFfmpeg(path.join(d, 'worker-ffmpeg.log')).some((l) => l.includes('-c:v libx264'))).toBe(true);
    expect(ranFfmpeg(log)).toEqual([]);

    w.child.kill('SIGTERM');
    expect(await w.exited).toBe(0);
    expect(spawnSync(process.execPath, [workerJs, 'health'], { env: e }).status).toBe(1);
    expect(ranFfmpeg(log)).toEqual([]);
  }, 30_000);

  it('a cancel from the web kills ffmpeg in the worker within 2 s', async () => {
    const d = tmp('paste-2proc-');
    const { a, log } = webApp(d);
    await videoPaste(a.store, 'vid00001', 'S-slow');
    const w = startProc(env(d));
    await started(w);
    const job = a.converter.request('vid00001', '');
    const slow = path.join(d, 'worker-ffmpeg.log.slow');
    const pid = Number(await until(() => fs.existsSync(slow) && fs.readFileSync(slow, 'utf8').trim(), 10_000, 'ffmpeg to start'));
    expect(alive(pid)).toBe(true);
    const t0 = Date.now();
    expect(a.converter.cancel(job.id)).toBe(true);
    await until(() => !alive(pid), 2_000, 'ffmpeg to be killed');
    const ms = Date.now() - t0;
    expect(ms).toBeLessThan(2_000);
    await until(() => w.logs.some((l) => l.msg === 'conversion_stopped' && l.job === job.id), 2_000, 'the worker to log the stop');
    expect(a.store.getJob(job.id)!.status).toBe('cancelled');
    expect(a.store.listAttachments('vid00001')).toEqual([]);
    expect(ranFfmpeg(log)).toEqual([]);
    w.child.kill('SIGTERM');
    expect(await w.exited).toBe(0);
  }, 30_000);

  it('SIGTERM while ffprobe hangs: the probe killed, the job back in the queue, exit 0 well inside the grace', async () => {
    const d = tmp('paste-2proc-');
    const { a } = webApp(d);
    // No stored facts (the web's test store probes nothing), so the worker probes the copy first.
    await videoPaste(a.store, 'vid00001', 'P-probe-hangs');
    const e = env(d);
    const w = startProc(e);
    await started(w);
    const job = a.converter.request('vid00001', '');
    const probe = path.join(d, 'worker-ffmpeg.log.probe');
    const pid = Number(await until(() => fs.existsSync(probe) && fs.readFileSync(probe, 'utf8').trim(), 10_000, 'ffprobe to start'));
    expect(alive(pid)).toBe(true);
    const t0 = Date.now();
    w.child.kill('SIGTERM');
    expect(await w.exited).toBe(0);
    // The grace is 20 s; a probe that ignored the signal would hold it all and lose the job.
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(alive(pid)).toBe(false);
    expect(a.store.getJob(job.id)).toMatchObject({ status: 'queued', leaseOwner: null, queuedAt: job.queuedAt });
    expect(w.logs.map((l) => l.msg)).toContain('conversion_requeued');
    expect(fs.readdirSync(e.CONVERT_SCRATCH_DIR)).toEqual([]);
  }, 40_000);

  it('SIGTERM: ffmpeg killed, the job back in the queue for the next worker, the row and heartbeat gone, exit 0', async () => {
    const d = tmp('paste-2proc-');
    const { a } = webApp(d);
    await videoPaste(a.store, 'vid00001', 'S-slow');
    const e = env(d);
    const w = startProc(e);
    await started(w);
    const job = a.converter.request('vid00001', '');
    const slow = path.join(d, 'worker-ffmpeg.log.slow');
    const pid = Number(await until(() => fs.existsSync(slow) && fs.readFileSync(slow, 'utf8').trim(), 10_000, 'ffmpeg to start'));
    const first = a.store.getJob(job.id)!.leaseOwner;
    expect(first).toBeTruthy();
    fs.rmSync(slow);

    w.child.kill('SIGTERM');
    expect(await w.exited).toBe(0);
    expect(alive(pid)).toBe(false);
    expect(a.store.getJob(job.id)).toMatchObject({ status: 'queued', progress: 0, leaseOwner: null, queuedAt: job.queuedAt });
    expect(a.store.latestWorker()).toBeNull();
    expect(fs.existsSync(e.WORKER_HEARTBEAT_FILE)).toBe(false);
    expect(fs.readdirSync(e.CONVERT_SCRATCH_DIR)).toEqual([]);
    expect(w.logs.map((l) => l.msg)).toEqual(expect.arrayContaining(['worker_stopping', 'conversion_requeued', 'worker_stopped']));

    // The next worker (the restarted container) picks it up from the start.
    const next = startProc(e);
    await until(() => fs.existsSync(slow), 10_000, 'the next worker to run it');
    const j = a.store.getJob(job.id)!;
    expect(j.status).toBe('running');
    expect(j.leaseOwner).not.toBe(first);
    next.child.kill('SIGTERM');
    expect(await next.exited).toBe(0);
  }, 40_000);
});
