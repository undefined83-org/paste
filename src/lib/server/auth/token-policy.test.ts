import { describe, expect, it } from 'vitest';
import { parseTokenPolicy, parseTokenFormPolicy, assertTokenExpiryWithinParent, parseTokenScopes, tokenExpiryDays } from './token-policy';
import { hasScope, anonymous } from './identity';
import { loadConfig } from '../config';

const now = Date.parse('2026-10-28T12:00:00Z');
describe('token policy', () => {
  it('defaults to 90 days and both scopes, supports a configurable default and never', () => {
    expect(parseTokenPolicy(undefined, undefined, 90, now)).toEqual({ expiresAt: new Date(now + 90 * 86400000), scopes: ['read', 'write'] });
    expect(parseTokenPolicy('', ['read'], 7, now)).toEqual({ expiresAt: new Date(now + 7 * 86400000), scopes: ['read'] });
    expect(parseTokenPolicy('never', [], 90, now)).toEqual({ expiresAt: null, scopes: [] });
    expect(parseTokenPolicy('2026-10-29T15:00:00+03:00', ['write'], 90, now).expiresAt).toEqual(new Date('2026-10-29T12:00:00Z'));
    expect(loadConfig({ TOKEN_EXPIRY_DAYS: '7' }, { validate: false }).tokenExpiryDays).toBe(7);
  });
  it.each(['0', '-1', '1.5', 'Infinity', 'x', '36501', ''])('rejects invalid default %s', value => {
    expect(() => tokenExpiryDays({ TOKEN_EXPIRY_DAYS: value })).toThrow('TOKEN_EXPIRY_DAYS');
  });
  it.each(['2026-10-28T12:00:00Z', '2026-10-27T12:00:00Z', '2027-02-29T12:00:00Z', '2027-02-30T12:00:00Z', '2027-13-01T12:00:00Z', '2027-01-01', '2027-01-01T24:00:00Z', 'tomorrow', 123, null])('rejects invalid or nonfuture expiry %s', value => {
    expect(() => parseTokenPolicy(value, undefined, 90, now)).toThrow('expires_at');
  });
  it('canonicalizes scope order and duplicates; rejects unknown grants and malformed lists', () => {
    expect(parseTokenScopes(['write', 'read', 'read'])).toEqual(['read', 'write']);
    expect(parseTokenScopes('read, write')).toEqual(['read', 'write']);
    for (const bad of [['admin'], ['READ'], ['read', 3], {}, null, '']) expect(() => parseTokenScopes(bad)).toThrow('scopes');
    const token = { ...anonymous(), source: 'token' as const, tokenScopes: ['read' as const] };
    expect(hasScope(token, 'read')).toBe(true);
    expect(hasScope(token, 'write')).toBe(false);
    expect(hasScope({ ...token, tokenScopes: undefined }, 'read')).toBe(false);
    expect(hasScope({ ...token, source: 'session' }, 'write')).toBe(true);
  });
  it('validates browser expiry choices without changing API timestamp inputs', () => {
    expect(parseTokenFormPolicy('default', undefined, 7, now).expiresAt).toEqual(new Date(now + 7 * 86400000));
    expect(parseTokenFormPolicy('30d', undefined, 7, now).expiresAt).toEqual(new Date(now + 30 * 86400000));
    expect(parseTokenFormPolicy('1y', undefined, 7, now).expiresAt).toEqual(new Date(now + 365 * 86400000));
    expect(parseTokenFormPolicy('never', undefined, 7, now).expiresAt).toBeNull();
    expect(() => parseTokenFormPolicy('2030-01-01T00:00:00Z', undefined, 7, now)).toThrow('invalid token expiry');
  });
  it('delegated expiry cannot be expanded, with equality and permanent parents allowed', () => {
    const parent = { ...anonymous(), source: 'token' as const, tokenExpiresAt: new Date(now + 86400000) };
    const equal = { expiresAt: parent.tokenExpiresAt, scopes: ['read' as const] };
    expect(() => assertTokenExpiryWithinParent(equal, parent)).not.toThrow();
    expect(() => assertTokenExpiryWithinParent({ ...equal, expiresAt: new Date(parent.tokenExpiresAt.getTime() + 1) }, parent)).toThrow('parent token expiry');
    expect(() => assertTokenExpiryWithinParent({ ...equal, expiresAt: null }, parent)).toThrow('parent token expiry');
    expect(() => assertTokenExpiryWithinParent(equal, { ...parent, tokenExpiresAt: undefined })).toThrow('parent token expiry unavailable');
    expect(() => assertTokenExpiryWithinParent({ ...equal, expiresAt: null }, { ...parent, tokenExpiresAt: null })).not.toThrow();
    expect(() => assertTokenExpiryWithinParent({ ...equal, expiresAt: null }, { ...parent, source: 'session' })).not.toThrow();
  });

});
