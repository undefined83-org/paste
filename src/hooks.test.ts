import { describe, expect, it } from 'vitest';
import { reroute } from './hooks';
import { baseLocale, getTextDirection, locales } from '#lib/paraglide/runtime.js';

describe('Paraglide localization plumbing', () => {
  it('delocalizes URL paths without disturbing unprefixed routes', () => {
    expect(baseLocale).toBe('en');
    expect(locales).toContain('en');
    expect(getTextDirection('en')).toBe('ltr');
    expect(reroute({ url: new URL('https://paste.example/auth/login') } as Parameters<typeof reroute>[0])).toBe('/auth/login');
    expect(reroute({ url: new URL('https://paste.example/en/auth/login') } as Parameters<typeof reroute>[0])).toBe('/auth/login');
    expect(reroute({ url: new URL('https://paste.example/') } as Parameters<typeof reroute>[0])).toBe('/');
  });
});
