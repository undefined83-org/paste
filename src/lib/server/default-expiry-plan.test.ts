// paste#11: paste-admin apply-default-expiry -- what giving every permanent paste a 90-day
// expiry would do, counted from creation or from now, and doing it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runAdmin } from './admin-cli';
import { Store } from './storage';

const DAY = 86_400_000;
const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

/** Three permanent pastes (200 and 10 days old, one with an attachment) and one with its own expiry. */
function seed(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-expiry-plan-'));
  dirs.push(dir);
  const s = Store.open(dir);
  const mk = (id: string, body: string, owner: string, ageDays: number, expiresAt: Date | null = null) => {
    const w = s.putBlob(id, body);
    s.createPaste({ id, kind: 'text', filename: id, contentType: 'text/plain', size: w.size, blobRef: w.ref, language: '', visibility: 'unlisted', ownerId: owner, ownerName: owner, createdAt: new Date(Date.now() - ageDays * DAY), updatedAt: null, expiresAt });
  };
  mk('old00001', 'x'.repeat(1000), 'alice', 200);
  s.addAttachment('old00001', 'a.png', 'image/png', Buffer.alloc(2000));
  mk('old00002', 'y'.repeat(500), 'bob', 120);
  mk('new00001', 'z'.repeat(100), 'alice', 10);
  mk('exp00001', 'e'.repeat(100), 'alice', 300, new Date(Date.now() + 365 * DAY));
  s.close();
  return dir;
}

async function admin(...argv: string[]) {
  const o: string[] = [];
  const e: string[] = [];
  const code = await runAdmin(argv, { stdout: { write: (s: string) => void o.push(s) }, stderr: { write: (s: string) => void e.push(s) }, env: {} });
  return { code, out: o.join(''), err: e.join('') };
}

describe('apply-default-expiry (paste#11)', () => {
  it('the plan: from creation expires the old ones at once, from now none; explicit expiries untouched', () => {
    const dir = seed();
    const s = Store.open(dir);
    try {
      const c = s.defaultExpiryPlan(90, 'created');
      expect(c.all).toEqual({ pastes: 4, bytes: 3700 });
      expect(c.permanent).toEqual({ pastes: 3, bytes: 3600 });
      expect(c.expireNow).toEqual({ pastes: 2, bytes: 3500 });
      expect(c.expireNowByOwner).toEqual({ alice: { pastes: 1, bytes: 3000 }, bob: { pastes: 1, bytes: 500 } });
      expect(c.applied).toBe(0);
      expect(s.getPaste('old00001').expiresAt).toBeNull(); // a plan changes nothing
      expect(s.defaultExpiryPlan(90, 'now').expireNow).toEqual({ pastes: 0, bytes: 0 });
    } finally {
      s.close();
    }
  });

  it('CLI: a dry run reports both choices and changes nothing; --apply needs --from and sets only permanent pastes', async () => {
    const dir = seed();
    const dry = await admin('apply-default-expiry', '--data-dir', dir);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain('permanent now       3 (0.0 MiB)');
    expect(dry.out).toMatch(/--from created\s+2 paste\(s\)/);
    expect(dry.out).toMatch(/--from now\s+0 paste\(s\)/);
    expect(dry.out).toContain('dry run: nothing changed');
    expect((await admin('apply-default-expiry', '--data-dir', dir, '--apply')).code).toBe(2);
    expect((await admin('apply-default-expiry', '--data-dir', dir, '--from', 'yesterday')).code).toBe(2);

    const done = await admin('apply-default-expiry', '--data-dir', dir, '--from', 'now', '--apply');
    expect(done.code).toBe(0);
    expect(done.out).toContain('applied: 3 paste(s) now expire 90 days from now');
    const s = Store.open(dir);
    try {
      for (const id of ['old00001', 'old00002', 'new00001']) {
        const left = (s.getPaste(id).expiresAt!.getTime() - Date.now()) / DAY;
        expect(left).toBeGreaterThan(89.9);
        expect(left).toBeLessThanOrEqual(90);
      }
      expect((s.getPaste('exp00001').expiresAt!.getTime() - Date.now()) / DAY).toBeGreaterThan(364); // its own, kept
      expect(s.defaultExpiryPlan(90, 'now').permanent.pastes).toBe(0); // idempotent: nothing left
    } finally {
      s.close();
    }
  });
});
