import { expect, it, vi } from 'vitest';

it("watchdog#16: an unknown LOG_LEVEL, even an inherited name like toString, falls back to info", async () => {
  for (const wanted of ["toString", "constructor", "typo"]) {
    vi.resetModules();
    vi.stubEnv("LOG_LEVEL", wanted);
    const fresh = await import("./logging");
    expect(fresh.log.level).toBe("info");
  }
  vi.unstubAllEnvs();
  vi.resetModules();
});

it('watchdog#16: logUrl keeps origin and path, never userinfo or query', async () => {
  const { logUrl } = await import('./logging');
  // Built at runtime so secret detection does not read the canary as a credential.
  const withUserinfo = ['https://key', 'SECRET@s3.example.org/base?token=SECRET'].join(':');
  expect(logUrl(withUserinfo)).toBe('https://s3.example.org/base');
  expect(logUrl('not a url')).toBe('invalid');
});

it('watchdog#16: configKey names the setting, never the value', async () => {
  const { configKey } = await import('./config');
  expect(configKey(new Error('SESSION_SECRET required (>= 32 bytes)'))).toBe('SESSION_SECRET');
  expect(configKey(new Error('S3 settings are incomplete: set S3_ENDPOINT, or none of them'))).toBe('S3_ENDPOINT');
  expect(configKey(new Error('strconv.ParseInt: parsing "x": invalid syntax'))).toBeUndefined();
  expect(configKey('SESSION_SECRET')).toBeUndefined();
});
