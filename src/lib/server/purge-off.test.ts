// paste#6: a server started on a restored copy for a restore drill must delete nothing. Its S3
// settings point at the live bucket, and the 10-minute purge deletes expired rows and their
// objects; PASTE_PURGE=off turns that loop off.
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.useRealTimers();
  delete process.env.PASTE_PURGE;
  vi.resetModules();
});

async function purgesAfter11Minutes(env: string | undefined): Promise<number> {
  vi.resetModules();
  vi.useFakeTimers();
  if (env === undefined) delete process.env.PASTE_PURGE;
  else process.env.PASTE_PURGE = env;
  // Fresh copies of the pipeline and the app singleton it reads, from one module graph.
  const { startup } = await import('./pipeline');
  const { newTestApp } = await import('../../../test/helpers');
  const a = newTestApp();
  const spy = vi.spyOn(a.store, 'purgeExpired').mockResolvedValue(0);
  startup(a);
  await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
  return spy.mock.calls.length;
}

describe('PASTE_PURGE (paste#6)', () => {
  it('off: the purge never runs', async () => {
    expect(await purgesAfter11Minutes('off')).toBe(0);
  });
  it('unset: the purge runs every 10 minutes', async () => {
    expect(await purgesAfter11Minutes(undefined)).toBe(1);
  });
});
