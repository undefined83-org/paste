// Password guess limits (paste#68): rate-limiter-flexible on Paste's own SQLite, so the counts
// survive a restart, are shared by every process on the data volume, and a flood of other keys
// never evicts a live count (each window ends on its own and is deleted by prune()).
import type Database from 'better-sqlite3';
import { RateLimiterRes, RateLimiterSQLite } from 'rate-limiter-flexible';

export const GUESS_LIMITS_TABLE = 'guess_limits';

/**
 * The table rate-limiter-flexible's SQLite store reads and writes, created here so the limiters
 * never run DDL themselves (tableCreated: true). Additive: older code ignores it, and a rollback
 * only leaves counts that end within one window.
 */
export function guessLimitsUp(db: Database.Database): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS ${GUESS_LIMITS_TABLE} (
    key    TEXT PRIMARY KEY,
    points INTEGER NOT NULL DEFAULT 0,
    expire INTEGER
);
CREATE INDEX IF NOT EXISTS guess_limits_expire ON ${GUESS_LIMITS_TABLE}(expire);
`);
}

export interface GuessLimitOptions {
  /** Guesses on one paste, from every client together, per window. */
  perPaste: number;
  /** Guesses from one client (user, IPv4 address or IPv6 /64), on every paste together, per window. */
  perClient: number;
  windowSeconds: number;
}

export const GUESS_LIMITS: GuessLimitOptions = { perPaste: 10, perClient: 100, windowSeconds: 15 * 60 };

interface GuessWindow {
  key: string;
  expire: number;
}

/** The windows an admitted guess was counted in; hand it back to succeeded(). */
export interface GuessTicket {
  client: GuessWindow;
  paste: GuessWindow;
}

/** Seconds to wait from a refusal; anything else (the database failed) is rethrown. */
function waitOf(e: unknown): number {
  if (e instanceof RateLimiterRes) return Math.max(1, Math.ceil(e.msBeforeNext / 1000));
  throw e;
}

/**
 * Two fixed windows per guess: the paste (like an account: more addresses give a guesser no more
 * guesses) and the client. A guess is reserved on both BEFORE the slow hash runs, so a
 * simultaneous batch cannot overrun the limit (paste#15); a right password then deletes the
 * paste's count and gives the client its reservation back, so only wrong guesses count.
 */
export class GuessLimits {
  private readonly paste: RateLimiterSQLite;
  private readonly client: RateLimiterSQLite;

  constructor(
    private readonly db: Database.Database,
    readonly opts: GuessLimitOptions = GUESS_LIMITS,
  ) {
    const limiter = (keyPrefix: string, points: number) =>
      new RateLimiterSQLite({
        storeClient: db,
        storeType: 'better-sqlite3',
        tableName: GUESS_LIMITS_TABLE,
        tableCreated: true,
        // prune() runs from the purge timer instead of a timer per limiter.
        clearExpiredByTimeout: false,
        keyPrefix,
        points,
        duration: opts.windowSeconds,
      });
    this.paste = limiter('guess-paste', opts.perPaste);
    this.client = limiter('guess-client', opts.perClient);
  }

  /**
   * Reserve one guess on both keys: `{ wait: 0, ticket }` = admitted and counted, otherwise the
   * seconds to wait. The client goes first: the library counts a refused consume too, so a client
   * already over its own limit must never reach (and fill) the paste's count. A paste refusal
   * gives the client its point back.
   */
  async admit(pasteId: string, client: string): Promise<{ wait: 0; ticket: GuessTicket } | { wait: number }> {
    try {
      await this.client.consume(client);
    } catch (e) {
      return { wait: waitOf(e) };
    }
    const clientWindow = this.window(this.client.getKey(client));
    try {
      await this.paste.consume(pasteId);
    } catch (e) {
      this.giveBack(clientWindow);
      return { wait: waitOf(e) };
    }
    return { wait: 0, ticket: { client: clientWindow, paste: this.window(this.paste.getKey(pasteId)) } };
  }

  /**
   * A right password: the paste's count goes, and the client's reserved guess is returned. Both
   * act only on the windows the guess was counted in, never on a window that started since.
   */
  succeeded(ticket: GuessTicket): void {
    this.db.prepare(`DELETE FROM ${GUESS_LIMITS_TABLE} WHERE key = ? AND expire = ?`).run(ticket.paste.key, ticket.paste.expire);
    this.giveBack(ticket.client);
  }

  /** The window a key is counted in right now (read straight after its consume). */
  private window(key: string): GuessWindow {
    const expire = this.db.prepare(`SELECT expire FROM ${GUESS_LIMITS_TABLE} WHERE key = ?`).pluck().get(key) as number | undefined;
    return { key, expire: expire ?? -1 };
  }

  /** One point back to that window only, never below 0. */
  private giveBack(w: GuessWindow): void {
    this.db.prepare(`UPDATE ${GUESS_LIMITS_TABLE} SET points = points - 1 WHERE key = ? AND expire = ? AND points > 0`).run(w.key, w.expire);
  }

  /** Delete ended windows; returns how many. Run from the purge timer. */
  prune(now = Date.now()): number {
    return this.db.prepare(`DELETE FROM ${GUESS_LIMITS_TABLE} WHERE expire < ?`).run(now).changes;
  }

  /** Every count, for tests. */
  clear(): void {
    this.db.prepare(`DELETE FROM ${GUESS_LIMITS_TABLE}`).run();
  }

  get size(): number {
    return this.db.prepare(`SELECT count(*) FROM ${GUESS_LIMITS_TABLE}`).pluck().get() as number;
  }
}
