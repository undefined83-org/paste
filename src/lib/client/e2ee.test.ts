import { describe, expect, it } from 'vitest';
import { decryptPayload, encryptPayload, extractKeyInput, parseKeyHash } from './e2ee';

describe('browser E2EE AES-256-GCM helpers', () => {
  it('round-trips payload with filename, language, and unicode content', async () => {
    const input = {
      filename: 'secret-notes.md',
      language: 'md',
      content: 'Top secret 🔐\nLine 2 with API key sk_live_1234567890',
    };
    const { envelope, keyFragment } = await encryptPayload(input);
    expect(envelope).not.toContain('Top secret');
    expect(envelope).not.toContain('secret-notes.md');
    const parsed = JSON.parse(envelope) as Record<string, unknown>;
    expect(parsed.v).toBe(1);
    expect(parsed.alg).toBe('A256GCM');
    expect(typeof parsed.iv).toBe('string');
    expect(typeof parsed.ct).toBe('string');
    expect(keyFragment).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const out = await decryptPayload(envelope, keyFragment);
    expect(out).toEqual(input);
  });

  it('produces fresh keys and IVs on every call', async () => {
    const a = await encryptPayload({ content: 'same text' });
    const b = await encryptPayload({ content: 'same text' });
    expect(a.keyFragment).not.toBe(b.keyFragment);
    expect(a.envelope).not.toBe(b.envelope);
  });

  it('fails cleanly with a wrong key or tampered ciphertext', async () => {
    const { envelope } = await encryptPayload({ content: 'classified' });
    const other = await encryptPayload({ content: 'other' });
    await expect(decryptPayload(envelope, other.keyFragment)).rejects.toThrow(/Decryption failed/);

    const env = JSON.parse(envelope) as { v: number; alg: string; iv: string; ct: string };
    const tampered = JSON.stringify({ ...env, ct: 'AAAA' + env.ct.slice(4) });
    await expect(decryptPayload(tampered, other.keyFragment)).rejects.toThrow();
  });

  it('rejects malformed envelopes and invalid keys', async () => {
    const { envelope } = await encryptPayload({ content: 'hello' });
    await expect(decryptPayload('not-json', 'short')).rejects.toThrow(/Malformed/);
    await expect(decryptPayload('{"v":2,"alg":"A256GCM","iv":"a","ct":"b"}', 'short')).rejects.toThrow(
      /Unsupported/,
    );
    await expect(decryptPayload(envelope, 'AAAA')).rejects.toThrow(/Invalid decryption key length/);
    await expect(decryptPayload(envelope, 'bad!key')).rejects.toThrow(/Invalid base64url/);
  });

  it('parses #k= fragments and full URLs cleanly', () => {
    const sample = 'AbCdEf0123456789_-AbCdEf0123456789_-AbCdEf0';
    expect(parseKeyHash(`#k=${sample}`)).toBe(sample);
    expect(parseKeyHash(`k=${sample}&foo=1`)).toBe(sample);
    expect(parseKeyHash('#L12-L20')).toBeNull();
    expect(parseKeyHash('')).toBeNull();
    expect(extractKeyInput(`https://paste.example/abc12#k=${sample}`)).toBe(sample);
    expect(extractKeyInput(`#k=${sample}`)).toBe(sample);
    expect(extractKeyInput(sample)).toBe(sample);
  });
});
