// The convert client parses every answer with the server's response schema (paste#61).
import { describe, expect, it } from 'vitest';
import { cancelJob, ConvertError, createPaste, getJob, getQueue, startConvert } from './convert-api';
import { mockApi } from '../../../test/api-mock';

const job = { id: 'j1', pasteId: 'p1', source: '', to: 'webp', state: 'queued', position: 1, progress: 0 };
const answer = (body: unknown, status = 200) => mockApi(() => Response.json(body, { status }));

describe('convert-api', () => {
  it('returns an answer that matches the schema', async () => {
    await expect(getJob('j1', answer(job))).resolves.toEqual(job);
    await expect(startConvert('p1', '', 'webp', answer(job, 202))).resolves.toEqual(job);
    await expect(getQueue(answer({ waiting: [], ended: [] }))).resolves.toEqual({ waiting: [], ended: [] });
  });

  it('refuses an answer the server would never send: a renamed or missing field', async () => {
    const { state, ...noState } = job;
    await expect(getJob('j1', answer({ ...noState, status: state }))).rejects.toThrow(/state/);
    await expect(getQueue(answer({ waiting: [{ id: 'j1', from: 'png', to: 'webp', mine: true }], ended: [] }))).rejects.toThrow();
  });

  it('sends requests the server accepts (the mock parses them)', async () => {
    const created = {
      live: false, live_status: 'off', id: 'p1', url: 'https://x/p1', raw_url: 'https://x/p1/raw', kind: 'file',
      size: 3, created_at: '2026-12-09T00:00:00Z', protected: false,
    };
    await expect(createPaste(new Blob(['abc']), 'a.png', 'unlisted', answer(created, 201))).resolves.toMatchObject({ id: 'p1' });
    await expect(startConvert('p1', '', 'webp', answer(job, 202))).resolves.toEqual(job);
  });

  it('a mock refuses a body the server would refuse', async () => {
    const f = answer(job, 202);
    const bad = await f('/api/pastes/p1/convert', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: 5 }) }).catch((e: Error) => e);
    expect(String(bad)).toMatch(/mock: requestConversion .*JSON body does not match/);
  });

  it('a refusal is a ConvertError with the server message', async () => {
    const err = await getJob('j1', answer({ error: 'conversion queue is full' }, 429)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConvertError);
    expect(err).toMatchObject({ status: 429, message: 'conversion queue is full' });
    await expect(cancelJob('j1', answer({ error: 'gone' }, 404))).resolves.toBeUndefined();
    await expect(cancelJob('j1', answer({ error: 'nope' }, 403))).rejects.toMatchObject({ status: 403, message: 'nope' });
  });
});
