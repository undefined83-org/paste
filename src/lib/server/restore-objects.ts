// Bringing a restored copy's objects back (paste#6). A restore is the volume
// snapshot AND the bucket as of the snapshot's instant. Rows committed at the
// snapshot can name objects deleted since -- an edit deletes the previous
// version's object, a delete the paste's -- and in a versioned bucket those
// survive only as noncurrent versions. Keys are content-addressed and never
// hold two contents, so any surviving version at the committed size is the
// row's bytes; checkObjects then confirms each one (and an attachment's digest).
//
// Only additive: a restore copies a noncurrent version back as the current
// one. Nothing is deleted or overwritten, so a dry run against the live
// bucket is safe, and an apply leaves at worst unreferenced objects.
import type { Finding, Report } from './verify';
import { KIND_MISSING } from './verify';
import type { ObjectStore } from './storage/objects';

export interface ObjectRestorePlan {
  /** Missing objects with a surviving version at the committed size. */
  restorable: { key: string; versionId: string; finding: Finding }[];
  /** Missing objects with none: the bucket no longer holds them. */
  unrecoverable: { key: string; finding: Finding; reason: string }[];
}

const S3_PATH = 's3:';

/** Plans the restore of every object the report found missing. Reads only. */
export async function planObjectRestore(report: Report, objects: ObjectStore): Promise<ObjectRestorePlan> {
  if (!objects.versions || !objects.restoreVersion) throw new Error(`${objects.describe} cannot list object versions`);
  const plan: ObjectRestorePlan = { restorable: [], unrecoverable: [] };
  for (const f of report.findings) {
    if (f.kind !== KIND_MISSING || !f.path.startsWith(S3_PATH)) continue;
    const key = f.path.slice(S3_PATH.length);
    const versions = await objects.versions(key);
    const v = versions.find((x) => !x.deleteMarker && x.size === f.expectedSize);
    if (v) plan.restorable.push({ key, versionId: v.versionId, finding: f });
    else {
      const reason = versions.length === 0 ? 'no version of the key exists' : `no version at ${f.expectedSize} bytes among ${versions.length}`;
      plan.unrecoverable.push({ key, finding: f, reason });
    }
  }
  return plan;
}

/** Makes each planned version current again. */
export async function applyObjectRestore(plan: ObjectRestorePlan, objects: ObjectStore): Promise<void> {
  for (const r of plan.restorable) await objects.restoreVersion!(r.key, r.versionId);
}
