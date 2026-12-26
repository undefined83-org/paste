import { describe, expect, it } from 'vitest';
import {
  JSON_TREE_MAX_BYTES,
  classifyDiffLine,
  formatLineHash,
  isUnifiedDiff,
  parseLineHash,
  splitCodeLines,
  tryParseJsonTree,
} from './code-view';

describe('code-view helpers', () => {
  it('parses and formats #L line anchors and ranges', () => {
    expect(parseLineHash('#L4', 10)).toEqual({ start: 4, end: 4 });
    expect(parseLineHash('#L4-L6', 10)).toEqual({ start: 4, end: 6 });
    expect(parseLineHash('#L8-L3', 10)).toEqual({ start: 3, end: 8 });
    expect(parseLineHash('L2-5', 10)).toEqual({ start: 2, end: 5 });
    expect(parseLineHash('#L8-L99', 10)).toEqual({ start: 8, end: 10 });
    expect(parseLineHash('#L11', 10)).toBeNull();
    expect(parseLineHash('#L0', 10)).toBeNull();
    expect(parseLineHash('#heading', 10)).toBeNull();
    expect(formatLineHash({ start: 4, end: 4 })).toBe('#L4');
    expect(formatLineHash({ start: 4, end: 6 })).toBe('#L4-L6');
  });

  it('splits code lines without phantom trailing line', () => {
    expect(splitCodeLines('')).toEqual(['']);
    expect(splitCodeLines('a\nb\n')).toEqual(['a', 'b']);
    expect(splitCodeLines('a\r\nb\r\nc')).toEqual(['a', 'b', 'c']);
  });

  it('detects and classifies unified diffs', () => {
    const patch = [
      'diff --git a/app.ts b/app.ts',
      '--- a/app.ts',
      '+++ b/app.ts',
      '@@ -1,2 +1,2 @@',
      '-const old = 1;',
      '+const next = 2;',
      ' export default next;',
    ].join('\n');
    expect(isUnifiedDiff(patch, '', '')).toBe(true);
    expect(isUnifiedDiff('plain text', 'diff', '')).toBe(true);
    expect(isUnifiedDiff('plain text', '', 'fix.patch')).toBe(true);
    expect(isUnifiedDiff('const x = 1;', 'ts', 'index.ts')).toBe(false);

    expect(patch.split('\n').map(classifyDiffLine)).toEqual([
      'meta', 'meta', 'meta', 'hunk', 'del', 'add', 'ctx',
    ]);
  });

  it('parses bounded valid JSON pastes for tree view', () => {
    const ok = tryParseJsonTree('{"a":1,"b":[true,null]}', 'json', '');
    expect(ok).toEqual({ ok: true, value: { a: 1, b: [true, null] } });
    expect(tryParseJsonTree('[1,2]', '', 'data.JSON')).toEqual({ ok: true, value: [1, 2] });
    expect(tryParseJsonTree('{bad', 'json', '')).toEqual({ ok: false });
    expect(tryParseJsonTree('{"a":1}', 'ts', 'data.ts')).toEqual({ ok: false });
    const huge = `{"s":"${'x'.repeat(JSON_TREE_MAX_BYTES)}"}`;
    expect(tryParseJsonTree(huge, 'json', 'huge.json')).toEqual({ ok: false });
  });
});
