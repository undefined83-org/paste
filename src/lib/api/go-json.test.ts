// The decoder field lists derived from the zod schemas are exactly the Go
// structs the decoder used before (paste#61), so error text and defaults
// on the wire are unchanged.
import { describe, expect, it } from 'vitest';
import { goStruct, decodeGoJSON } from '#lib/server/api/http.ts';
import { createPasteJson, updateMeJson, updatePasteJson } from './paste-schema';
import { convertJson } from './convert-schema';
import { createUserJson, mintTokenJson, previewJson, provisionAgentJson } from './account-schema';

describe('go-json schemas', () => {
  it('derive the Go struct fields in order', () => {
    expect(goStruct('createReq', 'api.createReq', createPasteJson).fields).toEqual({
      type: 'string', content: 'string', encoding: 'string', filename: 'string', language: 'string',
      visibility: 'string', slug: 'string', expires_in: 'string', password: 'string', generate_password: 'bool', live: 'bool',
      max_views: '*int', encrypted: 'bool',
    });
    expect(Object.keys(goStruct('createReq', 'api.createReq', createPasteJson).fields)).toEqual([
      'type', 'content', 'encoding', 'filename', 'language', 'visibility', 'slug', 'expires_in', 'password', 'generate_password', 'live',
      'max_views', 'encrypted',
    ]);
    expect(goStruct('updateReq', 'api.updateReq', updatePasteJson).fields).toEqual({
      content: '*string', filename: '*string', language: '*string', visibility: '*string', expires_in: '*string',
      password: '*string', generate_password: 'bool', live: '*bool',
    });
    expect(goStruct('updateSelfReq', 'api.updateSelfReq', updateMeJson).fields).toEqual({ name: 'string' });
    expect(goStruct('convertReq', 'api.convertReq', convertJson).fields).toEqual({ name: 'string', source: '*string', to: '*string' });
    expect(goStruct('mintTokenReq', 'api.mintTokenReq', mintTokenJson).fields).toEqual({ name: 'string', expires_at: '*string', scopes: '[]string' });
    expect(goStruct('createUserReq', 'api.createUserReq', createUserJson).fields).toEqual({ username: 'string', name: 'string', email: 'string', is_admin: 'bool' });
    expect(goStruct('provisionAgentReq', 'api.provisionAgentReq', provisionAgentJson).fields).toEqual({ username: 'string', name: 'string', expires_at: '*string' });
    expect(goStruct('previewReq', 'api.previewReq', previewJson).fields).toEqual({ content: 'string', live: 'bool' });
  });

  it('parse what the decoder returns, keeping its defaults', () => {
    const t = goStruct('updateReq', 'api.updateReq', updatePasteJson);
    const decoded = decodeGoJSON(Buffer.from('{"FileName":"a.txt","live":false}'), t);
    expect(updatePasteJson.parse(decoded)).toEqual({
      content: null, filename: 'a.txt', language: null, visibility: null, expires_in: null,
      password: null, generate_password: false, live: false,
    });
    const created = createPasteJson.parse(decodeGoJSON(Buffer.from('{"content":"x"}'), goStruct('c', 'api.c', createPasteJson)));
    expect(created).toMatchObject({ content: 'x', type: '', generate_password: false, live: false });
  });

  it('refuses a schema field without a Go type', async () => {
    const { z } = await import('zod');
    expect(() => goStruct('x', 'api.x', z.object({ a: z.string() }))).toThrow('x.a is not a go-json field');
  });
});
