// Port of internal/id/id_test.go.
import { describe, expect, it } from 'vitest';
import { ALPHABET, isReservedSlug, newId, newToken, validateSlug } from './id';

describe('id', () => {
  it('TestNew', () => {
    const got = newId(8);
    expect(got.length, `expected length 8, got ${got.length} (${got})`).toBe(8);
    for (const r of got) expect(ALPHABET.includes(r), `char ${r} not in alphabet`).toBe(true);
  });

  it('TestNewUnique', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const s = newId(8);
      expect(seen.has(s), `duplicate id ${s} at iter ${i}`).toBe(false);
      seen.add(s);
    }
  });

  it('TestNewZero', () => {
    expect(() => newId(0)).toThrow();
  });

  it('newToken is 40 chars of the alphabet (not in Go tests; guards the port)', () => {
    const t = newToken();
    expect(t).toMatch(/^[a-zA-Z0-9]{40}$/);
  });

  it('TestValidateSlug', () => {
    for (const ok of ['abc', 'my-paste', 'design-doc-2026', 'a1b2', 'slug-with-many-words-still-valid', 'sl0ug', 'p123-456-789-end']) {
      expect(validateSlug(ok), `validateSlug(${ok}) unexpected error`).toBeNull();
    }
    const cases: [string, string][] = [
      ['ab', 'too short'],
      ['a'.repeat(41), 'too long'],
      ['new', 'reserved'],
      ['API', 'reserved (case-insensitive)'],
      ['-leading', 'leading hyphen'],
      ['trailing-', 'trailing hyphen'],
      ['two--hyphens', 'consecutive hyphens'],
      ['UPPER', 'uppercase'],
      ['has space', 'space'],
      ['under_score', 'underscore'],
      ['slash/here', 'slash'],
      ['42', 'too short (and digits)'],
      ['123456', 'all digits'],
    ];
    for (const [input, why] of cases) {
      expect(validateSlug(input), `validateSlug(${input}) (${why}): expected error, got nil`).not.toBeNull();
    }
  });

  it('validateSlug messages match Go formatting (port check)', () => {
    expect(validateSlug('ab')!.message).toBe('slug must be 3–40 characters');
    expect(validateSlug('API')!.message).toBe('slug "API" is reserved');
    expect(validateSlug('has space')!.message).toBe(
      "slug must contain only lowercase letters, digits, and hyphens (got ' ')",
    );
  });

  it('TestIsReservedSlug', () => {
    for (const r of ['new', 'mine', 'account', 'agents', 'moderate', 'openmode', 'api', 'mcp', 'auth', 'healthz', 'readyz', 'observatory', 'static', 'pastes', 'codecs']) {
      expect(isReservedSlug(r), `isReservedSlug(${r})`).toBe(true);
      expect(isReservedSlug(r.toUpperCase()), `isReservedSlug(${r} upper)`).toBe(true);
    }
    expect(isReservedSlug('my-cool-paste')).toBe(false);
  });
});
