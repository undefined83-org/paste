// Following a conversion from the bench (paste#42): the job until it ends, the server's line
// while the caller is at their waiting cap, and a cancel that falls back to the job's real state.
// One request (or job + line pair) in flight at a time; the next waits for the last answer.
// Errors back off up to a cap, a 401 stops for good, and stop() aborts what is in flight, so a
// page that was left or reset never hears from an old loop.
import { ConvertError, type Job, type Queue, type QueueRow } from './convert-api';
import { MAX_WAITING } from '#lib/convert/catalog.ts';

export interface FollowApi {
  getJob(id: string, signal?: AbortSignal): Promise<Job>;
  getQueue(signal?: AbortSignal): Promise<Queue>;
  cancelJob(id: string): Promise<void>;
}

export interface FollowView {
  /** A fresh look at the job; the line too when it answered. */
  job(j: Job, q: Queue | null): void;
  queue(q: Queue): void;
  /** 404: the server no longer knows the job. */
  gone(): void;
  /** 401 / 403: the session ended; following stops until the page is used again. */
  signedOut(): void;
  cancelled(): void;
  /** The DELETE failed and the job's state could not be read either. */
  cancelFailed(message: string): void;
}

export interface FollowTiming {
  /** Between answers while all is well, ms. */
  base: number;
  /** Errors (and a still-full line) double the wait up to this, ms. */
  max: number;
}

export const isActive = (j: Job) => j.state === 'queued' || j.state === 'running';

/** The caller's jobs the engine counts against its cap: theirs that is running, then theirs waiting. */
export const myJobs = (q: Queue | null): QueueRow[] => [...(q?.running?.mine ? [q.running] : []), ...(q?.waiting ?? []).filter((r) => r.mine)];

/** The caller may queue another conversion: fewer than MAX_WAITING of theirs are waiting or running
 *  (the engine's 429 counts both). */
export const hasRoom = (q: Queue | null) => myJobs(q).length < MAX_WAITING;

type Next = 'again' | 'slower' | 'stop';
const statusOf = (e: unknown) => (e instanceof ConvertError ? e.status : 0);

export class Follower {
  private gen = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ac: AbortController | null = null;
  private dead = false;

  constructor(
    private readonly api: FollowApi,
    private readonly view: FollowView,
    private readonly timing: FollowTiming = { base: 1000, max: 30000 },
  ) {}

  /** A token for work started now (a submit); it goes stale on stop(), reset or teardown. */
  token(): number {
    return this.gen;
  }
  current(token: number): boolean {
    return !this.dead && token === this.gen;
  }
  get destroyed(): boolean {
    return this.dead;
  }

  stop(): void {
    this.gen++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.ac?.abort();
    this.ac = null;
  }

  /** The page is gone: stop, and refuse anything started later. */
  destroy(): void {
    this.stop();
    this.dead = true;
  }

  /** Follows the job until it ends. */
  follow(id: string): void {
    this.loop(async (signal, live) => {
      let j: Job;
      try {
        j = await this.api.getJob(id, signal);
      } catch (e) {
        if (statusOf(e) !== 404) throw e;
        if (live()) this.view.gone();
        return 'stop';
      }
      let q: Awaited<ReturnType<typeof this.api.getQueue>> | null = null;
      try {
        q = await this.api.getQueue(signal);
      } catch {
        /* queue snapshot is optional; the job status still renders */
      }
      if (!live()) return 'stop';
      this.view.job(j, q);
      if (isActive(j)) return 'again';
      this.refreshQueue();
      return 'stop';
    });
  }

  /** Refused for a full waiting list (429): re-reads the line, slower each time, until there is room. */
  watchQueue(): void {
    this.loop(async (signal, live) => {
      const q = await this.api.getQueue(signal);
      if (!live()) return 'stop';
      this.view.queue(q);
      return hasRoom(q) ? 'stop' : 'slower';
    }, 'slower');
  }

  /** Cancels the job. When the DELETE fails, the job's state decides: still queued or running = keep following. */
  async cancel(id: string): Promise<void> {
    this.stop();
    const t = this.gen;
    try {
      await this.api.cancelJob(id);
      if (!this.current(t)) return;
      this.view.cancelled();
      this.refreshQueue();
    } catch (e) {
      if (!this.current(t)) return;
      let j: Job;
      try {
        j = await this.api.getJob(id);
      } catch {
        if (this.current(t)) this.view.cancelFailed(e instanceof Error ? e.message : String(e));
        return;
      }
      if (!this.current(t)) return;
      this.view.job(j, null);
      if (isActive(j)) this.follow(id);
      else this.refreshQueue();
    }
  }

  /** One read of the line (after a job ends), dropped if the page moved on. */
  refreshQueue(): void {
    const t = this.gen;
    this.api.getQueue().then(
      (q) => {
        if (this.current(t)) this.view.queue(q);
      },
      () => {},
    );
  }

  private loop(step: (signal: AbortSignal, live: () => boolean) => Promise<Next>, first: Next = 'again'): void {
    this.stop();
    if (this.dead) return;
    const gen = this.gen;
    const live = () => !this.dead && gen === this.gen;
    const { base, max } = this.timing;
    let delay = base;
    const wait = (n: Next) => (delay = n === 'again' ? base : Math.min(delay * 2, max));
    const tick = async () => {
      this.timer = null;
      const ac = new AbortController();
      this.ac = ac;
      let next: Next;
      try {
        next = await step(ac.signal, live);
      } catch (e) {
        if (!live()) return;
        const st = statusOf(e);
        if (st === 401 || st === 403) {
          this.stop();
          this.view.signedOut();
          return;
        }
        next = 'slower';
      }
      if (!live()) return;
      if (this.ac === ac) this.ac = null;
      if (next === 'stop') return;
      this.timer = setTimeout(tick, wait(next));
    };
    this.timer = setTimeout(tick, first === 'again' ? base : wait(first));
  }
}
