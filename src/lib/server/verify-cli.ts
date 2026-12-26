// Port of cmd/verify-restore/main.go. Answers whether every committed row in
// a Paste data directory resolves to the bytes it claims.
//
//   verify-restore /path/to/restored/data
//   verify-restore -api http://127.0.0.1:8080 -canary ID /path/to/restored/data
//
// With -api it then reads the canaries and a spread of historical pastes
// through a server started from the exact image against the same restored
// tree, and compares each response with the bytes on disk (readback.ts).
//
// Rows whose bytes are in the object store (paste#21) are checked against the
// bucket the environment names -- the same S3_* settings the server reads
// (OBJECT_STORE need not be s3) -- for existence and size, and digest for
// attachments.
// Without those settings such rows make the run "could not tell" (exit 2),
// unless -skip-object-store says to report them as NOT CHECKED instead: a
// volume snapshot alone does not contain them.
//
// -restore-objects (paste#6) then looks, in a versioned bucket, for a surviving
// version of each object the copy's rows name and the bucket no longer has
// current (deleted after the snapshot), and reports them as restorable rather
// than missing; with -apply it copies each back as the current version and
// checks it again (restore-objects.ts). Only additive, never a delete.
//
// Exit 0 when the tree satisfies the contract, 1 when it does not, 2 on a
// usage or I/O failure. The distinction matters for automation: "damaged"
// and "could not tell" must not be the same exit code.
//
// POINT THIS AT A COPY. SQLite replays any WAL it finds, which writes to the
// tree -- required, because rows committed only to the WAL are still
// committed and skipping them would under-report.
//
// Entry point: scripts/verify-restore.ts (bundled to build/scripts/verify-restore.js).
import { loadConfig, validateObjectStore } from './config';
import { Exit, FlagSet, type Output } from './goflag';
import { objectStoreFor } from './objectstore';
import { expectFromObjects, readBack, selectTargets, type Result } from './readback';
import type { ObjectStore } from './storage/objects';
import { applyObjectRestore, planObjectRestore, type ObjectRestorePlan } from './restore-objects';
import {
  KIND_DIGEST_MISMATCH, KIND_MISSING, KIND_SIZE_MISMATCH, checkObjects, collectUnreferencedObjects, findingString, run, type Finding, type Kind, type Report,
} from './verify';

export interface IO {
  stdout: Output;
  stderr: Output;
  /** OBJECT_STORE / S3_* come from here (default: none). */
  env?: Record<string, string | undefined>;
  /** Replaces the object store the env would configure (tests). */
  objects?: ObjectStore | null;
}

/**
 * The bucket the env's S3 settings name (whatever OBJECT_STORE says, as in
 * the server), or null without them; throws on incomplete settings.
 */
function objectsFromEnv(io: IO): ObjectStore | null {
  if (io.objects !== undefined) return io.objects;
  const c = loadConfig(io.env ?? {}, { validate: false });
  validateObjectStore(c);
  return objectStoreFor(c);
}

/** Runs the CLI and returns the process exit code. */
export async function runVerifyRestore(argv: string[], io: IO, fetchFn: typeof fetch = fetch): Promise<number> {
  try {
    return await main(argv, io, fetchFn);
  } catch (e) {
    if (e instanceof Exit) return e.code;
    throw e;
  }
}

async function main(argv: string[], io: IO, fetchFn: typeof fetch): Promise<number> {
  const flags = new FlagSet('verify-restore', io.stderr);
  const listOrphans = flags.bool('list-unreferenced', false, 'list every unreferenced blob rather than only counting them');
  const listObjectOrphans = flags.bool(
    'list-object-orphans',
    false,
    'read-only bucket inventory of keys this DB does not reference; needs ListBucket and an idle store',
  );
  const api = flags.string('api', '', 'base URL of a server started from the exact image on this restored tree; read pastes back through it');
  const canaryFlag = flags.string('canary', '', 'comma-separated paste ids written just before the backup; each must read back (needs -api)');
  const sampleFlag = flags.string('sample', '20', 'how many historical pastes to read back, spread oldest to newest (needs -api)');
  const skipObjects = flags.bool(
    'skip-object-store',
    false,
    'report rows whose bytes are in the object store as NOT CHECKED instead of failing to verify them',
  );
  const restoreObjects = flags.bool(
    'restore-objects',
    false,
    'find a surviving version of each object deleted since the snapshot; report it as restorable (dry run)',
  );
  const apply = flags.bool('apply', false, 'with -restore-objects: make those versions current again, then check them');
  flags.usage = () => {
    io.stderr.write('usage: verify-restore [flags] DATA_DIR\n\n');
    io.stderr.write('DATA_DIR must be a COPY: SQLite replays the WAL into it.\n\n');
    flags.printDefaults();
  };
  flags.parse(argv);
  if (flags.args().length !== 1) {
    flags.usage();
    return 2;
  }
  const canaries = canaryFlag().split(',').map((c) => c.trim()).filter(Boolean);
  const sample = Number(sampleFlag());
  if (!Number.isInteger(sample) || sample < 0) {
    io.stderr.write(`verify-restore: -sample must be a whole number, got ${JSON.stringify(sampleFlag())}\n`);
    return 2;
  }
  if (apply() && !restoreObjects()) {
    io.stderr.write('verify-restore: -apply needs -restore-objects\n');
    return 2;
  }
  if ((restoreObjects() || listObjectOrphans()) && skipObjects()) {
    io.stderr.write('verify-restore: -restore-objects and -list-object-orphans need the object store; drop -skip-object-store\n');
    return 2;
  }
  if (restoreObjects() && !apply() && api()) {
    io.stderr.write('verify-restore: -api reads the objects back, so it needs them restored: add -apply, or run -api afterwards\n');
    return 2;
  }
  if (!api() && canaries.length) {
    io.stderr.write('verify-restore: -canary needs -api: a canary is only proven by reading it back\n');
    return 2;
  }

  let report: Report;
  try {
    report = run(flags.args()[0]);
  } catch (e) {
    io.stderr.write(`verify-restore: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }

  let objects: ObjectStore | null = null;
  let plan: ObjectRestorePlan | null = null;
  if ((report.objectRows.length > 0 || listObjectOrphans()) && !skipObjects()) {
    try {
      objects = objectsFromEnv(io);
    } catch (e) {
      io.stderr.write(`verify-restore: object store: ${e instanceof Error ? e.message : String(e)}\n`);
      return 2;
    }
    if (!objects) {
      io.stderr.write(
        `verify-restore: ${report.objectRows.length} row(s) have their bytes in the object store, which this volume does not contain.\n` +
          'Set the S3_* settings to check them, or pass -skip-object-store to report them as not checked.\n',
      );
      return 2;
    }
    try {
      await checkObjects(report, objects);
      if (restoreObjects()) {
        plan = await planObjectRestore(report, objects);
        if (apply() && plan.restorable.length > 0) {
          await applyObjectRestore(plan, objects);
          // Check every object row again, the restored ones included.
          report.findings = report.findings.filter((f) => !f.path.startsWith('s3:'));
          report.objectsChecked = 0;
          await checkObjects(report, objects);
        } else if (!apply()) {
          // Restorable is not damage; it is reported in its own section below.
          const planned = new Set(plan.restorable.map((r) => r.finding));
          report.findings = report.findings.filter((f) => !planned.has(f));
        }
      }
      if (listObjectOrphans()) await collectUnreferencedObjects(report, objects);
    } catch (e) {
      io.stderr.write(`verify-restore: object store: ${e instanceof Error ? e.message : String(e)}\n`);
      return 2;
    }
  }

  const out = (s: string) => io.stdout.write(s);
  out(`integrity_check      ${report.integrityCheck}\n`);
  if (report.integrityCheck !== 'ok') {
    // Reported on its own, because a damaged database makes every row count
    // below meaningless rather than merely alarming.
    io.stderr.write('database integrity failed; row checks not attempted\n');
    return 1;
  }
  // The denominators print whether or not anything failed. A zero finding
  // count says nothing without them -- an empty database also produces none.
  out(`pastes checked       ${report.pastesChecked}\n`);
  out(`attachments checked  ${report.attachmentsChecked}\n`);
  // Only when there are any, so a data-directory-only tree reads as before.
  if (report.objectRows.length > 0) {
    if (objects) out(`object store rows    ${report.objectRows.length} (${report.objectsChecked} checked in ${objects.describe})\n`);
    else out(`object store rows    ${report.objectRows.length} NOT CHECKED here (-skip-object-store)\n`);
  }
  if (plan) {
    const n = plan.restorable.length + plan.unrecoverable.length;
    if (apply()) out(`objects restored     ${plan.restorable.length} of ${n} missing (${plan.unrecoverable.length} unrecoverable)\n`);
    else out(`objects restorable   ${plan.restorable.length} of ${n} missing (${plan.unrecoverable.length} unrecoverable); dry run, nothing changed\n`);
  }
  out(`unreferenced blobs   ${report.unreferencedBlobs.length} (reported, not damage)\n`);
  out(`MISMATCHED ROWS      ${report.findings.length}\n`);

  if (listOrphans()) {
    // Go sort.Strings: byte-wise order.
    const orphans = [...report.unreferencedBlobs].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    for (const o of orphans) out(`  unreferenced  ${o}\n`);
  }

  if (listObjectOrphans()) {
    out(`unreferenced objects ${report.unreferencedObjects.length} (not damage; nothing deleted)\n`);
    for (const key of report.unreferencedObjects) out(`  unreferenced  s3:${key}\n`);
  }

  if (report.findings.length === 0) {
    if (plan && !apply() && plan.restorable.length > 0) {
      out('\nevery committed row resolves to its bytes or to a restorable version; add -apply to restore them\n');
      return 0;
    }
    out('\nevery committed row resolves to its bytes\n');
    if (!api()) return 0;
    return readbackSection(flags.args()[0], api(), canaries, sample, io, fetchFn, objects);
  }

  // Grouped by kind so a reader sees the shape before the list. A digest
  // mismatch and a missing blob are different faults and reading them
  // interleaved invites treating them as one.
  out('\n');
  const byKind = new Map<Kind, Finding[]>();
  for (const f of report.findings) byKind.set(f.kind, [...(byKind.get(f.kind) ?? []), f]);
  for (const kind of [KIND_MISSING, KIND_SIZE_MISMATCH, KIND_DIGEST_MISMATCH]) {
    const found = byKind.get(kind) ?? [];
    if (found.length === 0) continue;
    out(`${kind} (${found.length})\n`);
    for (const f of found) {
      out(`  ${findingString(f)}\n`);
      const lost = plan?.unrecoverable.find((u) => `s3:${u.key}` === f.path);
      if (lost) out(`      not restorable: ${lost.reason}\n`);
      // The row's own timestamp, where it has one: a mismatch on a
      // recently-updated row is consistent with the overwrite race, and one
      // on an untouched row is a different fault.
      if (f.updatedAt) out(`      row updated ${f.updatedAt.toISOString().replace(/\.\d{3}Z$/, 'Z')}\n`);
    }
  }
  return 1;
}

async function readbackSection(
  dataDir: string, api: string, canaries: string[], sample: number, io: IO, fetchFn: typeof fetch, objects: ObjectStore | null,
): Promise<number> {
  const out = (s: string) => io.stdout.write(s);
  let results: Result[];
  let unreadable: { id: string; why: string }[];
  try {
    const sel = selectTargets(dataDir, canaries, sample);
    unreadable = sel.unreadableCanaries;
    if (objects) await expectFromObjects(sel.targets, objects);
    results = await readBack(api, sel.targets, fetchFn);
  } catch (e) {
    io.stderr.write(`verify-restore: readback: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  // Denominators first, for the same reason as above: "0 failed" says nothing
  // about a readback that read nothing.
  const failed = results.filter((r) => !r.ok).length + unreadable.length;
  const canaryCount = results.filter((r) => r.reason === 'canary').length;
  out(`\napi readback         ${api}\n`);
  out(`canaries read        ${canaryCount} (${canaries.length} named)\n`);
  out(`historical read      ${results.length - canaryCount}\n`);
  out(`READBACK FAILURES    ${failed}\n`);
  for (const u of unreadable) out(`  FAILED  canary  ${u.id}  ${u.why}\n`);
  for (const r of results) {
    const what = r.name ? `${r.pasteId}/${r.name}` : r.pasteId;
    if (r.ok && r.sizeOnly) out(`  ok      ${r.reason.padEnd(6)}  ${what}  ${r.actualSize} B  size only: object store NOT CHECKED\n`);
    else if (r.ok) out(`  ok      ${r.reason.padEnd(6)}  ${what}  ${r.actualSize} B  sha256 ${r.actualSha256!.slice(0, 12)}\n`);
    else out(`  FAILED  ${r.reason.padEnd(6)}  ${what}  ${r.problem}\n`);
  }
  if (results.length === 0 && unreadable.length === 0) {
    // Nothing anonymous-readable and no canary: the readback proved nothing.
    io.stderr.write('readback read nothing: name a -canary, or the restored tree has no public or unlisted paste\n');
    return 1;
  }
  if (failed) return 1;
  out('\nevery canary and sampled paste reads back with its committed bytes\n');
  return 0;
}
