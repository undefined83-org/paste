import { afterEach, expect, it, vi } from 'vitest';
import { logFailure } from './errors';
import { handleError } from '../../hooks.server';

afterEach(() => vi.restoreAllMocks());

it('logs the S3 status and an allowlisted S3 code, and no text from the SDK error', () => {
  vi.stubEnv('S3_SECRET_ACCESS_KEY', 'test-s3-secret');
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    const cause = Object.assign(new Error('refused test-s3-secret Bearer private-token glpat-private https://u:pass@example.test/?token=private-token'), {
      name: 'S3Error', Code: 'AccessDenied', $metadata: { httpStatusCode: 403 },
      $response: { body: 'private body', headers: { authorization: 'private auth' } },
    });
    logFailure({ requestId: 'receipt' }, new Error('write blob', { cause }));
    const line = String(output.mock.calls[0][0]);
    expect(JSON.parse(line)).toMatchObject({ level: 'error', msg: 'request_failed', request_id: 'receipt', s3_status: 403, s3_code: 'AccessDenied',
      err: { category: 'error', type: 'Error', cause: { category: 'error' } } });
    expect(line).not.toMatch(/test-s3-secret|private|u:pass|refused|write blob/);
  } finally { vi.unstubAllEnvs(); }
});

it('logs an unhandled SvelteKit route error and puts its receipt in the JSON error object', async () => {
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const result = await handleError({ kind: 'unknown', error: new Error('unexpected failure'),
    event: { locals: { requestId: 'unhandled-receipt' } } } as unknown as Parameters<typeof handleError>[0]);
  expect(result).toEqual({ message: 'internal server error', request_id: 'unhandled-receipt' });
  expect(JSON.parse(String(output.mock.calls[0][0]))).toMatchObject({ msg: 'request_failed', request_id: 'unhandled-receipt', err: { type: 'Error' } });
  expect(String(output.mock.calls[0][0])).not.toContain('unexpected failure');
});

it('logs an S3 code outside the allowlist as other, and finds the SDK error deep in the cause chain', () => {
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const sdk = Object.assign(new Error('x'), { name: 'Custom-SECRET', $metadata: { httpStatusCode: 9999 } });
  logFailure({ requestId: 'deep' }, new Error('a', { cause: new Error('b', { cause: sdk }) }));
  const line = String(output.mock.calls[0][0]);
  const row = JSON.parse(line);
  expect(row).toMatchObject({ request_id: 'deep', s3_code: 'other' });
  expect(row.s3_status).toBeUndefined();
  expect(line).not.toContain('SECRET');
});

it('logs LOG_LEVEL-independent fields: level label, ISO time, service, redacted secrets', async () => {
  const { createLog } = await import('./logging');
  const lines: string[] = [];
  createLog({ write: (s: string) => void lines.push(s) }).error({ token: 'SECRET-CANARY', user: { password: 'SECRET-CANARY' },
    err: Object.assign(new Error('connect SECRET-CANARY'), { code: 'ECONNREFUSED' }) }, 'probe_failed');
  const row = JSON.parse(lines[0]);
  expect(row).toMatchObject({ level: 'error', service: 'paste', msg: 'probe_failed', token: '[redacted]', user: { password: '[redacted]' },
    err: { category: 'system', code: 'ECONNREFUSED' } });
  expect(row.time).toMatch(/^\d{4}-\d\d-\d\dT/);
  expect(lines[0]).not.toContain('SECRET-CANARY');
});
