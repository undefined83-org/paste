import { describe, expect, it } from 'vitest';
import { category, forUpload, limitsLine } from './catalog';
import type { Formats } from '#lib/client/convert-api.ts';

const formats = (maxUploadBytes: number): Formats => ({
  maxUploadBytes,
  categories: [{ id: 'audio', caps: { maxBytes: 500 * 2 ** 20 }, timeoutSec: 60, pairs: [] }],
});

describe('forUpload', () => {
  it('holds an upload to the request limit and leaves the stored-file caps alone', () => {
    const f = formats(50 * 2 ** 20);
    expect(category(forUpload(f), 'audio')?.caps.maxBytes).toBe(50 * 2 ** 20);
    expect(category(f, 'audio')?.caps.maxBytes).toBe(500 * 2 ** 20);
    expect(limitsLine(f, 'audio')).toContain('50');
  });

  it('changes nothing when the server names a higher limit', () => {
    expect(category(forUpload(formats(2 ** 40)), 'audio')?.caps.maxBytes).toBe(500 * 2 ** 20);
  });
});
