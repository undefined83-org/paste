// Tests for linear-time pre-upload secret redaction (undefined83-org/paste#76).
import { describe, expect, it } from 'vitest';
import { ALICE_U1, call, json, jsonInit, multipartBody, newTestApp } from '../../../test/helpers';
import type { PasteResp } from './api/api';
import type { AttachmentResp } from './api/attachments';
import type { Identity } from './auth/identity';
import { loadConfig } from './config';
import { McpServer } from './mcp/server';
import { isTextPayload, REDACTED, redactSecrets, redactUploadBuffer } from './secret-redaction';
import { newStore } from './storage/testutil';

const mcpUser: Identity = {
  userId: 'u1',
  username: 'alice',
  email: '',
  name: '',
  avatarUrl: '',
  isAdmin: false,
  source: 'token',
  tokenScopes: ['read', 'write'],
};

interface McpToolResult {
  isError?: boolean;
  content: Array<{ type?: string; text: string }>;
  structuredContent: Record<string, unknown>;
}

async function callMcp(s: McpServer, name: string, args: Record<string, unknown>): Promise<McpToolResult> {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const res = await s.handle(
    new Request('http://test.local/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }),
    mcpUser,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: McpToolResult }).result;
}

describe('secret-redaction unit tests', () => {
  it('redacts tokens, PEM keys, URL credentials, Bearer/Basic headers, and secret assignments', () => {
    const pem = ['-----BEGIN ', 'RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234\n-----END ', 'RSA PRIVATE KEY-----'].join('');
    const cases: Array<[string, string, number]> = [
      [['glpat', 'abcdefghijklmnop'].join('-'), REDACTED, 1],
      [['glrt', '0123456789abcdef'].join('-'), REDACTED, 1],
      [['hvs', 'CAESIJ1234567890abcdef'].join('.'), REDACTED, 1],
      [['sk-ant-api03', 'abcdefghijklmnop'].join('-'), REDACTED, 1],
      [['sk-proj', 'abcdefghijklmnop1234'].join('-'), REDACTED, 1],
      [['ghp', '1234567890abcdefghij123456'].join('_'), REDACTED, 1],
      [['github_pat', '1234567890abcdefghij123456'].join('_'), REDACTED, 1],
      [['xoxb', '1234567890', 'abcdef'].join('-'), REDACTED, 1],
      [['AKIA', 'IOSFODNN7EXAMPLE'].join(''), REDACTED, 1],
      [['ASIA', 'IOSFODNN7EXAMPLE'].join(''), REDACTED, 1],
      [['AIza', 'SyA1234567890abcdefghijklmnopqrs'].join(''), REDACTED, 1],
      [['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3OCJ9', 'abcdefgh12345678'].join('.'), REDACTED, 1],
      ['Authorization: Bearer supersecrettoken123', `Authorization: Bearer ${REDACTED}`, 1],
      ['Authorization: Basic dXNlcjpwYXNzMTIzNA==', `Authorization: Basic ${REDACTED}`, 1],
      [`before ${pem} after`, `before ${REDACTED} after`, 1],
      [['postgres+ssl://admin', 's3cr3tpass@db.internal:5432/app'].join(':'), `postgres+ssl://admin:${REDACTED}@db.internal:5432/app`, 1],
      ['DB_PASSWORD=my-prod-password', `DB_PASSWORD=${REDACTED}`, 1],
      ['"api_key": "live-secret-key-99"', `"api_key": "${REDACTED}"`, 1],
      ['"password": "my secret, with; spaces"', `"password": "${REDACTED}"`, 1],
      ["DB_PASSWORD='pass with \\'escaped\\' quote and space'", `DB_PASSWORD='${REDACTED}'`, 1],
      ['"Authorization": "Bearer supersecrettoken123"', `"Authorization": "Bearer ${REDACTED}"`, 1],
      ['__Host-client-session=deadbeef1234', `__Host-client-session=${REDACTED}`, 1],
    ];
    for (const [input, expected, count] of cases) {
      const res = redactSecrets(input);
      expect(res.text, input).toBe(expected);
      expect(res.redactionsCount, input).toBe(count);
      // Idempotent on second pass.
      const again = redactSecrets(res.text);
      expect(again.text, `idempotent: ${input}`).toBe(expected);
      expect(again.redactionsCount, `idempotent count: ${input}`).toBe(0);
    }
  });

  it('avoids false positives on code diffs, commit SHAs, hashes, TypeScript types, manifests, and IAM inventory metadata', () => {
    const cleanSamples = [
      'commit 93c601dc002a904d844b4e86b497acb07a30f00f\nAuthor: Dev <dev@example.com>',
      'sha256: 71a85930728f367a2086077b7ae1411319421549d18473a3e8258b6451520433',
      'diff --git a/src/auth/token.ts b/src/auth/token.ts\n+export interface Auth { token: string; password?: string | null; secret: boolean; }',
      'const token = req.headers.get("authorization");\nconst password = config.password;',
      'API_KEY=${API_KEY}\nSECRET_TOKEN=$MY_SECRET\nDB_PASSWORD=process.env.DB_PASSWORD',
      'password: null, token: undefined, secret: false, session: true',
      'token=<your-token-here> password=changeme api_key=*** secret=[redacted]',
      'https://example.com/path/to/file.ts',
      // ExternalSecret & IAM credential inventory metadata (undefined83-org/paste#76 note 206623).
      'secretKey: HCLOUD_TOKEN\nsecretName: paste-secrets\nsecretRef: openbao-store\nsecret_store: cloud-prices-gitlab-store',
      '{"secretKey":"S3_REGION","secretName":"app-secrets","token_association":"historical record from 2026"}',
      '{"secret":"cloud-prices-gitlab-store","current_credential_reference":"gitlab:pat/349","token_status":"active"}',
      '{"secretKey":"username","token":"historical","api_key":"HCLOUD_TOKEN"}',
      // IAM feed summary/provenance fields (undefined83-org/paste#76 note 208244).
      '{"secrets":"no token, hash, cookie, or raw secret is present in this inventory payload"}',
      '{"native_secret_controller_acceptance":"accepted by controller"}',
      '{"credential_replacement_provenance":"rotated via MR 12345; token: verified clean after rollout"}',
      '{"retained_previous_credentials":"none retained; old keys are revoked"}',
      '{"secret_name":"app-runtime-k8s-config-bundle"}',
    ];
    for (const sample of cleanSamples) {
      const res = redactSecrets(sample);
      expect(res.redactionsCount, sample).toBe(0);
      expect(res.text, sample).toBe(sample);
    }
    // Prefixed tokens inside excluded metadata keys are still caught by TOKEN_PATTERNS.
    const leakedInRef = `{"secretKey":"${['glpat', 'abcdefghijklmnop'].join('-')}"}`;
    expect(redactSecrets(leakedInRef)).toEqual({ text: `{"secretKey":"${REDACTED}"}`, redactionsCount: 1 });
    // Bare `secret` with a generic hyphenated value, raw non-space values under plural keys,
    // and nested secret fields inside metadata objects remain redacted.
    expect(redactSecrets('{"secret":"app-runtime-k8s-config-bundle"}')).toEqual({
      text: `{"secret":"${REDACTED}"}`,
      redactionsCount: 1,
    });
    expect(redactSecrets('{"secrets":"raw_secret_value_99"}')).toEqual({
      text: `{"secrets":"${REDACTED}"}`,
      redactionsCount: 1,
    });
    expect(redactSecrets('{"retained_previous_credentials":"old_raw_secret_99"}')).toEqual({
      text: `{"retained_previous_credentials":"${REDACTED}"}`,
      redactionsCount: 1,
    });
    expect(redactSecrets('{"token_audit":{"token":"real_nested_secret_99"}}')).toEqual({
      text: `{"token_audit":{"token":"${REDACTED}"}}`,
      redactionsCount: 1,
    });
  });

  it('skips binary uploads and buffers with NUL bytes', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.from('token=glpat-abcdefghijklmnop\0')]);
    expect(isTextPayload('image', 'image/png', 'shot.png')).toBe(false);
    expect(isTextPayload('video', 'video/mp4', 'clip.mp4')).toBe(false);
    expect(isTextPayload('file', 'application/octet-stream', 'dump.bin')).toBe(false);
    expect(isTextPayload('file', 'application/octet-stream', '.env.production')).toBe(true);
    expect(isTextPayload('text', 'text/plain', '')).toBe(true);
    const out = redactUploadBuffer(png, 'file', 'text/plain', 'weird.txt');
    expect(out.redactionsCount).toBe(0);
    expect(out.buffer.equals(png)).toBe(true);
  });

  it('runs in linear time on multi-MB pathological ReDoS inputs', () => {
    const run2m = 'a'.repeat(2_000_000);
    const base64Json = `{"image":"${'A1b2C3d4'.repeat(250_000)}=="}`;
    const longScheme = `${'a'.repeat(2_000_000)}://`;
    const unclosedPems = ['-----BEGIN ', 'PRIVATE KEY-----\n'].join('').repeat(20_000);
    const tokenRun = 'token'.repeat(400_000);

    const started = performance.now();
    expect(redactSecrets(run2m)).toEqual({ text: run2m, redactionsCount: 0 });
    expect(redactSecrets(base64Json)).toEqual({ text: base64Json, redactionsCount: 0 });
    expect(redactSecrets(longScheme)).toEqual({ text: longScheme, redactionsCount: 0 });
    expect(redactSecrets(unclosedPems)).toEqual({ text: unclosedPems, redactionsCount: 0 });
    expect(redactSecrets(tokenRun)).toEqual({ text: tokenRun, redactionsCount: 0 });
    expect(redactSecrets(`${run2m} glpat-abcdefghijklmnop ${run2m}`).redactionsCount).toBe(1);
    const elapsed = performance.now() - started;
    expect(elapsed, `pathological multi-MB redaction took ${Math.round(elapsed)} ms`).toBeLessThan(3_000);
  });

  it('defaults PASTE_SECRET_REDACTION_ENABLED to false for safe trial rollout', () => {
    const base = { SESSION_SECRET: '0123456789abcdef0123456789abcdef' };
    expect(loadConfig(base).secretRedactionEnabled).toBe(false);
    expect(loadConfig({ ...base, PASTE_SECRET_REDACTION_ENABLED: 'false' }).secretRedactionEnabled).toBe(false);
    expect(loadConfig({ ...base, PASTE_SECRET_REDACTION_ENABLED: 'true' }).secretRedactionEnabled).toBe(true);
  });
});

describe('REST and MCP pre-upload secret redaction integration', () => {
  it('leaves uploads untouched when PASTE_SECRET_REDACTION_ENABLED is false (default)', async () => {
    newTestApp({ secretRedactionEnabled: false });
    const rawSecret = 'token=glpat-abcdefghijklmnop';
    const created = await call('POST', '/api/pastes', jsonInit({ type: 'text', content: rawSecret }, ALICE_U1));
    expect(created.status).toBe(201);
    expect(created.headers.get('X-Paste-Redactions')).toBeNull();
    const body = await json<PasteResp>(created);
    expect(body.redactions_count).toBeUndefined();

    const raw = await call('GET', `/${body.id}/raw`, { identity: ALICE_U1 });
    expect(await raw.text()).toBe(rawSecret);
  });

  it('redacts REST create (JSON, raw text, multipart), PATCH update, and text attachments when enabled', async () => {
    newTestApp({ secretRedactionEnabled: true });

    // 1. JSON create with secret -> redacted + metadata + header.
    const jsonCreate = await call(
      'POST',
      '/api/pastes',
      jsonInit({ type: 'text', content: 'key=glpat-abcdefghijklmnop\nDB_PASSWORD=topsecretpass' }, ALICE_U1),
    );
    expect(jsonCreate.status).toBe(201);
    expect(jsonCreate.headers.get('X-Paste-Redactions')).toBe('2');
    const p1 = await json<PasteResp>(jsonCreate);
    expect(p1.redactions_count).toBe(2);
    const raw1 = await (await call('GET', `/${p1.id}/raw`, { identity: ALICE_U1 })).text();
    expect(raw1).toBe(`key=${REDACTED}\nDB_PASSWORD=${REDACTED}`);
    expect(raw1).not.toContain('glpat-abcdefghijklmnop');
    expect(raw1).not.toContain('topsecretpass');

    // Search must not index the redacted secret.
    const searchRes = await json<{ pastes: PasteResp[] }>(
      await call('GET', '/api/search?q=topsecretpass', { identity: ALICE_U1 }),
    );
    expect(searchRes.pastes).toHaveLength(0);

    // 2. PATCH update with secret -> redacted + metadata + header.
    const patchRes = await call(
      'PATCH',
      `/api/pastes/${p1.id}`,
      jsonInit({ content: 'updated sk-ant-api03-abcdefghijklmnop' }, ALICE_U1),
    );
    expect(patchRes.status).toBe(200);
    expect(patchRes.headers.get('X-Paste-Redactions')).toBe('1');
    const p1Updated = await json<PasteResp>(patchRes);
    expect(p1Updated.redactions_count).toBe(1);
    const raw1Updated = await (await call('GET', `/${p1.id}/raw`, { identity: ALICE_U1 })).text();
    expect(raw1Updated).toBe(`updated ${REDACTED}`);

    // 3. Raw text create with clean content -> no redactions_count or header.
    const rawCreate = await call('POST', '/api/pastes', {
      body: 'clean diff commit 93c601dc002a904d844b4e86b497acb07a30f00f',
      headers: { 'Content-Type': 'text/plain' },
      identity: ALICE_U1,
    });
    expect(rawCreate.status).toBe(201);
    expect(rawCreate.headers.get('X-Paste-Redactions')).toBeNull();
    const p2 = await json<PasteResp>(rawCreate);
    expect(p2.redactions_count).toBeUndefined();

    // 4. Multipart text file upload -> redacted.
    const mp = multipartBody([
      { name: 'file', filename: '.env.local', data: new TextEncoder().encode('OPENAI_API_KEY=sk-proj-abcdefghijklmnop1234\n') },
    ]);
    const mpRes = await call('POST', '/api/pastes', {
      body: mp.body,
      headers: { 'Content-Type': mp.contentType },
      identity: ALICE_U1,
    });
    expect(mpRes.status).toBe(201);
    expect(mpRes.headers.get('X-Paste-Redactions')).toBe('1');
    const p3 = await json<PasteResp>(mpRes);
    expect(p3.redactions_count).toBe(1);
    expect(await (await call('GET', `/${p3.id}/raw`, { identity: ALICE_U1 })).text()).toBe(`OPENAI_API_KEY=${REDACTED}\n`);

    // 5. Text attachment upload -> redacted.
    const att = multipartBody([
      { name: 'file', filename: 'notes.log', data: new TextEncoder().encode('Bearer supersecrettoken999\n') },
    ]);
    const attRes = await call('POST', `/api/pastes/${p1.id}/files`, {
      body: att.body,
      headers: { 'Content-Type': att.contentType },
      identity: ALICE_U1,
    });
    expect(attRes.status).toBe(201);
    expect(attRes.headers.get('X-Paste-Redactions')).toBe('1');
    const attBody = await json<AttachmentResp>(attRes);
    expect(attBody.redactions_count).toBe(1);
    const attRaw = await (await call('GET', `/${p1.id}/files/notes.log`, { identity: ALICE_U1 })).text();
    expect(attRaw).toBe(`Bearer ${REDACTED}\n`);
  });

  it('redacts MCP upload_text, update_paste, upload_file (text), and add_attachment (text) when enabled', async () => {
    const s = new McpServer({
      store: newStore(),
      publicUrl: 'http://test.local',
      maxBody: 10 << 20,
      issuer: 'https://gitlab.example.com',
      secretRedactionEnabled: true,
    });

    const created = await callMcp(s, 'upload_text', { content: 'vault=hvs.CAESIJ1234567890abcdef' });
    expect(created.isError).toBeUndefined();
    expect(created.structuredContent.redactions_count).toBeUndefined();
    expect(created.content[0].text).toContain('1 secret value(s) were automatically redacted');
    const id = created.structuredContent.id as string;

    const got = await callMcp(s, 'get_paste', { id });
    expect(got.structuredContent.content).toBe(`vault=${REDACTED}`);

    const updated = await callMcp(s, 'update_paste', { id, content: ['url=https://user', 'mysecret@host.example/api'].join(':') });
    expect(updated.isError).toBeUndefined();
    expect(updated.structuredContent.redactions_count).toBeUndefined();
    expect(updated.content[0].text).toContain('1 secret value(s) were automatically redacted');
    const got2 = await callMcp(s, 'get_paste', { id });
    expect(got2.structuredContent.content).toBe(`url=https://user:${REDACTED}@host.example/api`);

    const textFile = await callMcp(s, 'upload_file', {
      filename: 'config.json',
      content: Buffer.from('{"password":"hunter2secret"}').toString('base64'),
    });
    expect(textFile.isError).toBeUndefined();
    expect(textFile.structuredContent.redactions_count).toBeUndefined();
    expect(textFile.content[0].text).toContain('1 secret value(s) were automatically redacted');

    const att = await callMcp(s, 'add_attachment', {
      paste_id: id,
      name: 'trace.txt',
      content: Buffer.from('token=glpat-abcdefghijklmnop').toString('base64'),
    });
    expect(att.isError).toBeUndefined();
    expect(att.structuredContent.redactions_count).toBeUndefined();
    expect(att.content[0].text).toContain('1 secret value(s) were automatically redacted');

    // Clean upload omits redactions_count and note.
    const clean = await callMcp(s, 'upload_text', { content: 'nothing secret here' });
    expect(clean.structuredContent.redactions_count).toBeUndefined();
    expect(clean.content[0].text).not.toContain('redacted');
  });
});
