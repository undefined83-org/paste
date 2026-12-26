// Port of internal/verify/verify_test.go and verify_concurrent_test.go. Every
// Go assertion is kept.
//
// The trees below are built through the product's own storage layer rather
// than by writing rows and files directly. A verifier validated against a tree
// this test constructed to its own idea of the layout would prove only that
// the test and the verifier agree -- and the sharding is exactly the kind of
// detail both could get wrong in the same way.
//
// Concurrency: the Go tests race goroutine writers against the verifier. The
// TS Store is synchronous, so in-process "concurrency" would only ever show
// the verifier a quiescent tree -- the state that cannot fail. The writers
// therefore run in worker threads (testing/verify-writer.worker.mjs) that
// drive the real Store from another thread, while this thread verifies.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import { Store, VISIBILITY_PUBLIC, KIND_TEXT } from './storage';
import {
  KIND_DIGEST_MISMATCH, KIND_MISSING, KIND_SIZE_MISMATCH, attachmentPathFor, blobPath, blobPathFor, findingString, run,
  type Finding, type Report,
} from './verify';

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {
      // ignore
    }
  }
});

function seed(): { dir: string; store: Store } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-verify-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = Store.open(dir);
  let closed = false;
  const close = store.close.bind(store);
  store.close = () => {
    if (!closed) {
      closed = true;
      close();
    }
  };
  cleanups.unshift(() => store.close());
  return { dir, store };
}

function createPaste(store: Store, id: string, body: string): string {
  const w = store.putBlob(id, body);
  store.createPaste({
    id, kind: KIND_TEXT, filename: id + '.txt', contentType: 'text/plain', size: w.size, blobRef: w.ref,
    visibility: VISIBILITY_PUBLIC, language: '', ownerId: '', ownerName: '', createdAt: new Date(), updatedAt: null, expiresAt: null,
  });
  return w.ref;
}

describe('verify (Go verify_test.go)', () => {
  // A tree the product wrote and nothing disturbed must verify clean. This is
  // the control: without it, a verifier that reported damage unconditionally
  // would pass every negative case below.
  it('clean tree verifies', () => {
    const { dir, store } = seed();
    createPaste(store, 'aa11clean', 'hello world');
    createPaste(store, 'bb22clean', 'second paste');
    store.addAttachment('aa11clean', 'notes.txt', 'text/plain', 'attached bytes');
    store.close();

    const report = run(dir);
    expect(report.integrityCheck).toBe('ok');
    expect(report.ok(), `clean tree reported findings: ${report.findings.map(findingString)}`).toBe(true);
    expect([report.pastesChecked, report.attachmentsChecked]).toEqual([2, 1]);
    expect(report.unreferencedBlobs).toEqual([]);
  });

  // THE EDIT RACE, staged exactly as a snapshot would catch it: the new bytes
  // are on disk at the path the row commits to and the row still commits the
  // old length. Content-addressing makes the live edit race unreachable, but a
  // torn file-level backup produces exactly this state.
  it('paste edit race is caught', () => {
    const { dir, store } = seed();
    const ref = createPaste(store, 'cc33race', 'original');
    store.close();

    fs.writeFileSync(blobPathFor(dir, 'cc33race', ref), 'a much longer replacement body');

    const report = run(dir);
    expect(report.ok(), 'the edit race was not detected').toBe(false);
    expect(report.findings).toHaveLength(1);
    const f = report.findings[0];
    expect([f.kind, f.table, f.id]).toEqual([KIND_SIZE_MISMATCH, 'pastes', 'cc33race']);
    expect(f.expectedSize).toBe('original'.length);
  });

  // THE ATTACHMENT OVERWRITE RACE AT ITS WORST: replacement content of exactly
  // the same length. Size agrees, so only the digest can see it.
  it('attachment overwrite race is caught even at equal length', () => {
    const { dir, store } = seed();
    createPaste(store, 'dd44race', 'body');
    const original = 'AAAAAAAAAAAAAAAA';
    const at = store.addAttachment('dd44race', 'data.bin', 'application/octet-stream', original);
    store.close();

    const replacement = 'BBBBBBBBBBBBBBBB';
    expect(replacement.length, 'this test is only meaningful when the lengths match').toBe(original.length);
    fs.writeFileSync(attachmentPathFor(dir, 'dd44race', 'data.bin', at.blobRef), replacement);

    const report = run(dir);
    expect(report.ok(), 'a same-length attachment overwrite went undetected').toBe(false);
    const f = report.findings[0];
    expect(f.kind).toBe(KIND_DIGEST_MISMATCH);
    expect(f.id).toBe('dd44race/data.bin');
  });

  // A row whose blob is gone entirely.
  it('missing blob is caught', () => {
    const { dir, store } = seed();
    const ref = createPaste(store, 'ee55gone', 'content');
    store.close();

    fs.rmSync(blobPathFor(dir, 'ee55gone', ref));
    const report = run(dir);
    expect(report.ok(), 'a missing blob went undetected').toBe(false);
    expect(report.findings[0].kind).toBe(KIND_MISSING);
    expect(report.findings[0].actualSize).toBe(-1);
  });

  // AN ORPHAN IS NOT DAMAGE. Every deletion path removes the row before the
  // blob, so residue is expected and the contract calls it harmless.
  it('unreferenced blob is reported but not damage', () => {
    const { dir, store } = seed();
    createPaste(store, 'ff66keep', 'kept');
    store.close();

    const orphan = blobPath(dir, 'ff66orph');
    fs.mkdirSync(path.dirname(orphan), { recursive: true });
    fs.writeFileSync(orphan, 'nobody points at me');

    const report = run(dir);
    expect(report.ok(), `an orphan was counted as damage: ${report.findings.map(findingString)}`).toBe(true);
    expect(report.unreferencedBlobs).toHaveLength(1);
  });

  // A half-written temporary is unreferenced by construction and naming it an
  // orphan would be noise on every run that catches a write in flight.
  it('in-flight temporary is not reported as orphan', () => {
    const { dir, store } = seed();
    createPaste(store, 'gg77temp', 'content');
    store.close();

    fs.writeFileSync(path.join(path.dirname(blobPath(dir, 'gg77temp')), '.tmp-123456'), 'partial');
    const report = run(dir);
    expect(report.ok()).toBe(true);
    expect(report.unreferencedBlobs).toEqual([]);
  });

  it('a missing database is an error, not a verdict', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-verify-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    expect(() => run(dir)).toThrow(`no paste.sqlite in ${dir}: stat ${path.join(dir, 'paste.sqlite')}: no such file or directory`);
  });
});

// ---------------------------------------------------------------------------
// verify_concurrent_test.go

// A zero-length blob is its own control: a length check can be written so
// that it passes (`size != 0 && size != row.size`) and silently exempts the
// most likely truncation a partial write produces.
describe('verify (Go verify_concurrent_test.go)', () => {
  it('zero-length blob is caught', () => {
    const { dir, store } = seed();
    const ref = createPaste(store, 'aa11zero', 'bytes that will be truncated');
    store.close();

    const p = blobPathFor(dir, 'aa11zero', ref);
    // Truncate rather than delete: the file must still EXIST.
    fs.truncateSync(p, 0);
    expect(fs.statSync(p).size, 'truncate did not empty the blob').toBe(0);

    const report = run(dir);
    expect(report.ok(), 'a zero-length blob for a committed row verified clean').toBe(false);
    const found = report.findings.some((f) => f.kind === KIND_SIZE_MISMATCH && findingString(f).includes('aa11zero'));
    expect(found, 'zero-length blob not reported as a size mismatch').toBe(true);
  });

  // A finding observed against a LIVE tree is not automatically damage: the
  // verifier enumerates rows with a cursor and stats each blob afterwards, and
  // deletePaste removes the row before the bytes. A finding is damage only if
  // it PERSISTS: the row is still committed and the blob still unresolvable
  // when re-checked.
  /** The committed row's version and whether its blob is damaged right now, read on a fresh connection. */
  function damagedNow(dir: string, f: Finding): { ref: string; damaged: boolean } | null {
    const db = new Database(path.join(dir, 'paste.sqlite'));
    try {
      db.pragma('busy_timeout = 5000');
      // An attachment finding names the paste AND the attachment
      // ("<paste>/<name>"); the paste row has to be asked about by the
      // paste's own id, or every attachment finding reads as transient skew.
      const lookup = f.table === 'attachments' ? f.id.split('/')[0] : f.id;
      const row = db.prepare(`SELECT size, COALESCE(blob_ref, '') AS ref FROM pastes WHERE id = ?`).get(lookup) as
        | { size: number; ref: string }
        | undefined;
      if (!row) return null; // the row was deleted; the pair was never simultaneous
      if (f.table === 'attachments') return { ref: row.ref, damaged: true }; // still committed, so the finding stands
      try {
        return { ref: row.ref, damaged: fs.statSync(blobPathFor(dir, f.id, row.ref)).size !== row.size };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ref: row.ref, damaged: true };
        throw e;
      }
    } finally {
      db.close();
    }
  }

  /**
   * Damage counts only if it PERSISTS: the same committed version is still damaged on a second
   * fresh read 100 ms later. A writer moving on in between (an edit, a delete) means the first
   * read caught it mid-flight (#30: one CI failure in hundreds of runs that never reproduced).
   * Real damage, as the controls below plant it, stays put, so they still catch it. When it does
   * count, the row and the paste's files are logged, so a future CI failure explains itself.
   */
  function persists(dir: string, f: Finding): boolean {
    const first = damagedNow(dir, f);
    if (!first?.damaged) return false;
    const t0 = Date.now();
    while (Date.now() - t0 < 100) { /* the writers run on worker threads */ }
    const second = damagedNow(dir, f);
    const stays = !!second?.damaged && second.ref === first.ref;
    if (stays && f.table === 'pastes') {
      const shard = path.dirname(blobPathFor(dir, f.id, first.ref));
      let files: string[] | string;
      try { files = fs.readdirSync(shard).filter((n) => n.startsWith(f.id)); } catch (e) { files = String(e); }
      console.error('persistent damage', JSON.stringify({ finding: f, committedRef: first.ref, files }));
    }
    return stays;
  }

  interface WriterOpts {
    prefix: string;
    workers: number;
    rounds: number;
    edit?: boolean;
    attach?: boolean;
    strict?: boolean;
  }

  function startWriters(dir: string, o: WriterOpts): { done: () => boolean; finished: Promise<string[]> } {
    let remaining = o.workers;
    const errors: string[] = [];
    const finished = Promise.all(
      Array.from({ length: o.workers }, (_, worker) =>
        new Promise<void>((resolve) => {
          const w = new Worker(new URL('./testing/verify-writer.worker.mjs', import.meta.url), {
            workerData: { dir, worker, rounds: o.rounds, prefix: o.prefix, edit: !!o.edit, attach: !!o.attach, strict: !!o.strict },
            execArgv: process.allowedNodeEnvironmentFlags.has('--experimental-transform-types')
              ? ['--experimental-transform-types', '--no-warnings', '--import', new URL('./testing/ts-register.mjs', import.meta.url).href]
              : ['--no-warnings', '--import', 'tsx', '--import', new URL('./testing/ts-register.mjs', import.meta.url).href],
          });
          w.on('message', (m: { error: string | null }) => {
            if (m.error) errors.push(m.error);
          });
          w.on('error', (e: Error) => errors.push(e.message));
          w.on('exit', () => {
            remaining--;
            resolve();
          });
        }),
      ),
    ).then(() => errors);
    return { done: () => remaining === 0, finished };
  }

  const tick = () => new Promise((r) => setImmediate(r));

  function tryRun(dir: string): Report | null {
    try {
      return run(dir);
    } catch {
      // The database is busy under load; that is not damage.
      return null;
    }
  }

  // The contract under test: an ATOMIC snapshot of the live tree is always
  // restorable, i.e. at every instant every committed row's blob is present
  // at the committed size and digest. So the verifier runs against the LIVE
  // tree while writers hammer it (never a `cp -r`, which would manufacture
  // findings no atomic snapshot could contain).
  it('verifier finds no damage during concurrent writes', async () => {
    const { dir, store } = seed();
    // Historical rows, so the verifier always has something to check.
    for (let i = 0; i < 5; i++) createPaste(store, `hist${String(i).padStart(4, '0')}`, `historical ${i}`);

    const writers = startWriters(dir, { prefix: 'cw', workers: 4, rounds: 25, edit: true, attach: true, strict: true });

    // Verify repeatedly WHILE they run. A single pass at the end would only
    // observe a quiescent tree, which is the state that cannot fail.
    let passes = 0;
    let observed = 0;
    const damage: Finding[] = [];
    while (!writers.done() && damage.length === 0) {
      const report = tryRun(dir);
      if (report) {
        passes++;
        for (const f of report.findings) {
          observed++;
          if (persists(dir, f)) damage.push(f);
        }
      }
      await tick();
    }
    const errors = await writers.finished;
    expect(errors, 'writer failed').toEqual([]);

    // REACHABILITY: the verifier actually ran against the live tree while the
    // writers were working.
    expect(passes, 'the verifier never completed a pass during concurrent writes').toBeGreaterThan(0);
    expect(damage, `verifier found PERSISTENT damage on a live tree after ${passes} passes`).toEqual([]);

    // And the final state is clean, with the denominator proving it looked.
    const final = run(dir);
    expect(final.ok(), `final tree is damaged: ${final.findings.map(findingString)}`).toBe(true);
    expect(final.pastesChecked, 'the final run checked no pastes, so its clean verdict means nothing').toBeGreaterThan(0);
    console.log(
      `live-tree passes=${passes} transient-findings-discounted=${observed} pastes=${final.pastesChecked} attachments=${final.attachmentsChecked} unreferenced=${final.unreferencedBlobs.length}`,
    );
  }, 30_000); // writers on worker threads; the 5 s default fails under runner load (#30)

  async function hunt(dir: string, deadlineMs: number): Promise<Finding[]> {
    const found: Finding[] = [];
    const deadline = Date.now() + deadlineMs;
    while (Date.now() < deadline && found.length === 0) {
      const report = tryRun(dir);
      if (report) for (const f of report.findings) if (persists(dir, f)) found.push(f);
      await tick();
    }
    return found;
  }

  // THE CONTROL for the test above: "discount findings that do not persist" is
  // one edit away from "discount every finding". So the same live workload
  // runs with genuine, PERSISTENT damage introduced part-way through.
  it('concurrent harness still detects persistent damage', async () => {
    const { dir, store } = seed();
    const victim = 'victim01';
    const ref = createPaste(store, victim, 'bytes that will be damaged mid-run');

    const writers = startWriters(dir, { prefix: 'dm', workers: 3, rounds: 20 });
    // The damage, introduced while the writers are running.
    fs.truncateSync(blobPathFor(dir, victim, ref), 0);

    const found = await hunt(dir, 3000);
    await writers.finished;

    expect(found.length, 'the concurrent harness discounted REAL damage as transient skew').toBeGreaterThan(0);
    expect(found.some((f) => f.id === victim), 'damage was reported, but not for the damaged paste').toBe(true);
  }, 30_000); // writers on worker threads; the 5 s default fails under runner load (#30)

  // persists() decides which findings count as damage, so a blindness in it
  // is invisible in exactly the way a green run is. This drives persists()
  // against findings the VERIFIER built. The paste arm is the discriminating
  // control: the only difference between the two findings is whether the id
  // carries a "/name" suffix.
  it('persists is not blind to attachment findings', () => {
    const { dir, store } = seed();
    const pasteVictim = 'bb22probe';
    const pasteRef = createPaste(store, pasteVictim, 'paste bytes that will be damaged');
    const attachHost = 'aa11probe';
    createPaste(store, attachHost, 'host body');
    const at = store.addAttachment(attachHost, 'a.txt', 'text/plain', 'attachment bytes that will be damaged');

    fs.truncateSync(blobPathFor(dir, pasteVictim, pasteRef), 0);
    fs.truncateSync(attachmentPathFor(dir, attachHost, 'a.txt', at.blobRef), 0);

    const report = run(dir);
    let sawPaste = false;
    let sawAttachment = false;
    for (const f of report.findings) {
      if (f.table === 'pastes') {
        sawPaste = true;
        expect(persists(dir, f), `persists() discounted real paste damage: ${findingString(f)}`).toBe(true);
      } else if (f.table === 'attachments') {
        sawAttachment = true;
        expect(persists(dir, f), `persists() discounted real ATTACHMENT damage: ${findingString(f)}`).toBe(true);
      }
    }
    expect(sawPaste, 'the verifier reported no paste finding, so the control arm proved nothing').toBe(true);
    expect(sawAttachment, 'the verifier reported no attachment finding, so the subject arm proved nothing').toBe(true);
  });

  // The attachment half of the persistent-damage control. Attachments are the
  // only kind carrying a digest, so the only place digest-mismatch can fire.
  it('concurrent harness still detects persistent attachment damage', async () => {
    const { dir, store } = seed();
    const host = 'victim02';
    createPaste(store, host, 'host body');
    const at = store.addAttachment(host, 'payload.bin', 'application/octet-stream', 'attachment bytes that will be damaged mid-run');

    const writers = startWriters(dir, { prefix: 'da', workers: 3, rounds: 20, attach: true });
    fs.truncateSync(attachmentPathFor(dir, host, 'payload.bin', at.blobRef), 0);

    const wantId = `${host}/payload.bin`;
    const found = await hunt(dir, 3000);
    await writers.finished;

    expect(found.length, 'the concurrent harness discounted REAL persistent ATTACHMENT damage as transient skew').toBeGreaterThan(0);
    expect(found.some((f) => f.id === wantId), `damage was reported, but not for the damaged attachment ${wantId}`).toBe(true);
  }, 30_000); // writers on worker threads; the 5 s default fails under runner load (#30)
});
