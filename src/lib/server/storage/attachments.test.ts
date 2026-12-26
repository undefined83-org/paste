// Port of internal/storage/attachments_test.go.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { newStore, tempDir } from './testutil';
import { DB_FILENAME, effectiveContentType, Store, validateAttachmentName, type PasteInput } from './index';

describe('attachments', () => {
  it('TestValidateAttachmentName', () => {
    const cases: [string, boolean][] = [
      ['screenshot.png', true],
      ['a.b.c.txt', true],
      ['under_score-and-dash.log', true],
      ['1.png', true],
      ['', false],
      ['.hidden', false], // leading dot
      ['foo/bar.png', false], // slash
      ['foo bar.png', false], // space
      ['FOO.png', false], // uppercase
      ['..', false], // pure ..
      ['a/../b', false], // path traversal
      ['a'.repeat(130) + '.png', false], // too long
    ];
    for (const [name, ok] of cases) {
      const err = validateAttachmentName(name);
      if (ok) expect(err, `validateAttachmentName(${name}) = ${err}, want nil`).toBeNull();
      else expect(err, `validateAttachmentName(${name}) = nil, want error`).not.toBeNull();
    }
  });

  it('TestAttachmentRoundTrip', async () => {
    const s = newStore();
    const p: PasteInput = { id: 'abcd1234', kind: 'text', filename: 'report.md', size: 4, ownerId: 'u1', ownerName: 'alice', createdAt: new Date() };
    p.blobRef = s.putBlob(p.id, 'body').ref;
    s.createPaste(p);

    const at = s.addAttachment(p.id, 'shot.png', 'image/png', 'png-bytes');
    expect(at.size).toBe(9);
    expect(at.sha256, 'SHA256 empty').not.toBe('');

    let rows = s.listAttachments(p.id);
    expect(rows.length === 1 && rows[0].name === 'shot.png', `ListAttachments = ${JSON.stringify(rows)}`).toBe(true);

    // Re-add the same name overwrites the existing row.
    s.addAttachment(p.id, 'shot.png', 'image/png', 'v2-bytes');
    rows = s.listAttachments(p.id);
    expect(rows.length).toBe(1);

    const { file, attachment: got } = s.openAttachment(p.id, 'shot.png');
    try {
      expect(got.size).toBe(8);
    } finally {
      file.close();
    }

    await s.removeAttachment(p.id, 'shot.png');
    expect(() => s.openAttachment(p.id, 'shot.png'), 'OpenAttachment after Remove: got nil err').toThrow();

    // Cascade on DeletePaste.
    s.addAttachment(p.id, 'x.png', 'image/png', 'x');
    await s.deletePaste(p.id);
    rows = s.listAttachments(p.id);
    expect(rows.length).toBe(0);
  });

  it('TestAttachmentNameRejectsTraversal', () => {
    const s = newStore();
    const p: PasteInput = { id: 'trav1234', kind: 'text', size: 1, createdAt: new Date() };
    p.blobRef = s.putBlob(p.id, 'x').ref;
    s.createPaste(p);
    expect(() => s.addAttachment(p.id, '../escape.png', 'image/png', 'x')).toThrow();
  });

  // ---- port checks (not in Go tests) ----
  it('no attachment count limit, content-type fallback and stream variant', async () => {
    const s = newStore();
    const p: PasteInput = { id: 'lim12345', kind: 'text', size: 1 };
    p.blobRef = s.putBlob(p.id, 'x').ref;
    s.createPaste(p);
    // The 32-per-paste cap is gone (paste#14, operator 2026-10-01): one paste holds a whole
    // reference set. 200 is well past the old cap; overwriting a name still replaces it.
    for (let i = 0; i < 200; i++) s.addAttachment(p.id, `f${i}.png`, '', 'x');
    expect(s.listAttachments(p.id)).toHaveLength(200);
    expect(() => s.addAttachment(p.id, 'f0.png', '', 'y')).not.toThrow();
    expect(s.listAttachments(p.id)).toHaveLength(200);

    const q: PasteInput = { id: 'ctype123', kind: 'text', size: 1 };
    q.blobRef = s.putBlob(q.id, 'x').ref;
    s.createPaste(q);
    const a = await s.addAttachmentStream(q.id, 'clip.mp4', 'application/octet-stream', new Blob(['vid']).stream());
    expect(a.contentType).toBe('video/mp4');
    expect(s.getAttachment(q.id, 'clip.mp4').size).toBe(3);
    expect(effectiveContentType('', 'x.unknown')).toBe('application/octet-stream');
    expect(effectiveContentType('binary/octet-stream', 'x.unknown')).toBe('binary/octet-stream');
    expect(effectiveContentType('Application/Octet-Stream; x=1', 'a.PNG')).toBe('image/png');
    expect(effectiveContentType('text/plain', 'a.png')).toBe('text/plain');
  });

  it('removes a historical row whose blob_ref is NULL (MR !73 re-review)', async () => {
    const dir = tempDir();
    const s = Store.open(dir);
    try {
      const p: PasteInput = { id: 'null1234', kind: 'text', size: 1 };
      p.blobRef = s.putBlob(p.id, 'x').ref;
      s.createPaste(p);
      const a = s.addAttachment(p.id, 'old.png', 'image/png', 'old-bytes');
      // A row from before content addressing: no ref, the bytes under the bare name.
      const legacy = path.join(dir, 'attachments', p.id.slice(0, 2), p.id, 'old.png');
      fs.renameSync(path.join(path.dirname(legacy), a.blobRef), legacy);
      const db = new Database(path.join(dir, DB_FILENAME));
      try {
        db.prepare('UPDATE attachments SET blob_ref = NULL WHERE paste_id = ? AND name = ?').run(p.id, 'old.png');
      } finally {
        db.close();
      }
      await s.removeAttachment(p.id, 'old.png');
      expect(s.listAttachments(p.id)).toEqual([]);
      expect(fs.existsSync(legacy)).toBe(false);
      // The version guard still holds for such a row: a ref it doesn't have removes nothing.
      s.addAttachment(p.id, 'old2.png', 'image/png', 'b');
      const db2 = new Database(path.join(dir, DB_FILENAME));
      try {
        db2.prepare('UPDATE attachments SET blob_ref = NULL WHERE paste_id = ? AND name = ?').run(p.id, 'old2.png');
      } finally {
        db2.close();
      }
      await expect(s.removeAttachment(p.id, 'old2.png', 'old2.png.0123456789abcdef')).rejects.toThrow();
      expect(s.listAttachments(p.id).map((x) => x.name)).toEqual(['old2.png']);
    } finally {
      s.close();
    }
  });
});
