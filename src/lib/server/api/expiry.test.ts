// Port of internal/api/expiry_test.go.
import { describe, expect, it } from 'vitest';
import { parseExpiry } from './expiry';

const HOUR = 3_600_000;

describe('parseExpiry', () => {
  it('TestParseExpiry', () => {
    const cases: [string, number, boolean][] = [
      ['', 0, false],
      ['permanent', 0, false],
      ['1h', HOUR, false],
      ['1d', 24 * HOUR, false],
      ['7D', 7 * 24 * HOUR, false], // case-insensitive
      ['30d', 30 * 24 * HOUR, false],
      ['45m', 45 * 60_000, false],
      ['banana', 0, true],
    ];
    for (const [input, want, wantErr] of cases) {
      let got = 0;
      let err: unknown = null;
      try {
        got = parseExpiry(input);
      } catch (e) {
        err = e;
      }
      expect(err !== null, `parseExpiry(${JSON.stringify(input)}) err = ${err}`).toBe(wantErr);
      expect(got, `parseExpiry(${JSON.stringify(input)})`).toBe(want);
    }
  });

  it('accepts other Go durations and rejects non-positive ones', () => {
    expect(parseExpiry('1h30m')).toBe(90 * 60_000);
    expect(parseExpiry(' 1.5H ')).toBe(1.5 * HOUR);
    expect(parseExpiry('1ns')).toBeGreaterThan(0);
    expect(() => parseExpiry('-1h')).toThrow('invalid expiry; use 1h, 1d, 7d, 30d, or permanent');
    expect(() => parseExpiry('0s')).toThrow();
    expect(() => parseExpiry('1')).toThrow();
    expect(() => parseExpiry('1d2h')).toThrow(); // "d" is not a Go unit
  });
});
