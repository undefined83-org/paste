// Port of internal/storage/overwrite_window_test.go: the two windows
// undefined83-org/paste#5 exists for, pinned with new bytes on disk and the row not
// yet updated.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mustCreate, newStore, resolve } from './testutil';
import type { Store } from './store';

const sha256Of = (s: string) => createHash('sha256').update(s).digest('hex');
const committedSize = (s: Store, id: string) => s.getPaste(id).size;

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

describe('overwrite windows', () => {
  it('TestEditStagesANewVersionWithoutDisturbingTheLiveOne', async () => {
    const s = newStore();
    const p = mustCreate(s, 'editwin1', 'original');
    const originalSize = committedSize(s, p.id);

    const staged = s.putBlob(p.id, 'a much longer replacement body');

    // --- the snapshot instant: bytes written, row not yet updated ---
    expect(resolve(s, p.id).toString(), 'committed row resolves to new bytes before its update').toBe('original');
    expect(committedSize(s, p.id), 'committed size changed before the row was updated').toBe(originalSize);
    expect(originalSize, 'test baseline is wrong').toBe('original'.length);

    // --- commit ---
    p.size = staged.size;
    p.blobRef = staged.ref;
    await s.updatePaste(p);
    expect(resolve(s, p.id).toString()).toBe('a much longer replacement body');
    expect(committedSize(s, p.id)).toBe('a much longer replacement body'.length);

    // The superseded version is unlinked after the commit, never before.
    const old = s.blobPathFor(p.id, 'editwin1.' + sha256Of('original').slice(0, 16));
    expect(fs.existsSync(old), `superseded version survived the commit at ${old}`).toBe(false);
  });

  it('TestAttachmentOverwriteStagesWithoutDisturbingTheLiveOne', () => {
    const s = newStore();
    const p = mustCreate(s, 'attwin01', 'body');

    const original = 'AAAAAAAAAAAAAAAA';
    const first = s.addAttachment(p.id, 'data.bin', 'application/octet-stream', original);
    const replacement = 'BBBBBBBBBBBBBBBB';
    expect(replacement.length, 'this test is only meaningful at equal length').toBe(original.length);

    const { file, attachment: at } = s.openAttachment(p.id, 'data.bin');
    const buf = file.readHead(original.length);
    file.close();
    expect(buf.toString(), 'resolved to wrong bytes').toBe(original);
    expect(at.sha256, 'digest changed before the overwrite committed').toBe(first.sha256);

    const second = s.addAttachment(p.id, 'data.bin', 'application/octet-stream', replacement);
    expect(second.blobRef, 'the overwrite reused the live path; there is still a window').not.toBe(first.blobRef);

    const after = s.getAttachment(p.id, 'data.bin');
    expect(after.sha256 === second.sha256 && after.blobRef === second.blobRef, `row does not describe the new version: ${JSON.stringify(after)}`).toBe(true);
    const oldPath = s.attachmentPathFor(p.id, 'data.bin', first.blobRef);
    expect(fs.existsSync(oldPath), `superseded attachment survived at ${oldPath}`).toBe(false);
  });

  it('TestPurgeExpiredDeletesTheRowBeforeTheBytes', async (ctx) => {
    const s = newStore();
    const p = mustCreate(s, 'purgewin', 'content');
    p.expiresAt = new Date(Date.now() - 3600_000);
    await s.updatePaste(p);
    const blob = s.blobPathFor(p.id, p.blobRef);

    // Make the unlink fail: a shard directory with no write permission.
    const shard = path.dirname(blob);
    const mode = fs.statSync(shard).mode;
    fs.chmodSync(shard, 0o500);
    restore = () => fs.chmodSync(shard, mode);

    let failed = false;
    try {
      await s.purgeExpired();
    } catch {
      failed = true;
    } finally {
      restore?.();
      restore = null;
    }
    if (!failed) {
      ctx.skip(); // the unlink unexpectedly succeeded; cannot inject the failure (e.g. root)
      return;
    }

    // THE ASSERTION: the row is already gone (pasteIdExists, not getPaste —
    // an expired paste throws ExpiredError either way).
    expect(s.pasteIdExists(p.id), 'the row survived a failed unlink').toBe(false);
    expect(fs.existsSync(blob), 'blob vanished despite the failed unlink').toBe(true);
  });
});
