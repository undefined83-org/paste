// paste#9: probed media facts through the store, the REST API and MCP, with a fake prober
// (the real one is covered in media.test.ts). Facts belong to a version: an edit's new bytes
// get their own, and nothing is stored for a version that never commits.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ALICE_U1, call, json, multipartBody, newTestApp } from '../../../test/helpers';
import type { Identity } from './auth/identity';
import type { PasteResp } from './api/api';
import type { MediaFacts } from './media';
import { McpServer } from './mcp/server';
import { MemoryObjectStore, Store, type ObjectStore } from './storage';
import type { Probe } from './storage/store';

const HEVC10: MediaFacts = { videoCodec: 'hevc', codecTag: 'hvc1', profile: 'Main 10', bitDepth: 10, width: 1920, height: 1080, audioCodec: 'aac', codecs: 'hvc1.2.4.L120.B0' };
const H264: MediaFacts = { videoCodec: 'h264', codecTag: 'avc1', profile: 'High', bitDepth: 8, codecs: 'avc1.640028' };

/** A prober that reads the first byte: 'H' = HEVC 10-bit, 'A' = H.264, else not a video. */
function fakeProbe(seen: string[] = []): Probe {
  return async (file) => {
    seen.push(file);
    const b = fs.readFileSync(file);
    return b[0] === 0x48 ? HEVC10 : b[0] === 0x41 ? H264 : null;
  };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
function store(objects: ObjectStore | null, probe: Probe | null): Store {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-media-store-'));
  const s = Store.open(dir, { objects, probe });
  cleanups.push(() => { s.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return s;
}
const paste = (id: string, w: { ref: string; size: number; storage: 'fs' | 's3' }) => ({
  id, kind: 'video' as const, filename: 'clip.mp4', contentType: 'video/mp4', size: w.size, blobRef: w.ref, storage: w.storage,
  language: '', visibility: 'unlisted' as const, ownerId: 'u1', ownerName: 'alice', createdAt: new Date(), updatedAt: null, expiresAt: null,
});

const backends: [string, () => ObjectStore | null][] = [['data directory', () => null], ['object store', () => new MemoryObjectStore()]];

describe.each(backends)('media facts in the store (%s)', (_n, objects) => {
  it('per version: probed at write, stored when the row commits, new facts for an edit', async () => {
    const seen: string[] = [];
    const s = store(objects(), fakeProbe(seen));
    const w1 = await s.writePasteBytes('vid00001', 'video', Buffer.from('H-video'));
    expect(s.getMedia('vid00001', '', w1.ref)).toBeNull(); // not committed yet
    s.createPaste(paste('vid00001', w1));
    expect(s.getMedia('vid00001', '', w1.ref)).toEqual(HEVC10);
    const w2 = await s.writePasteBytes('vid00001', 'video', Buffer.from('A-video'));
    await s.updatePaste(paste('vid00001', w2));
    expect(s.getMedia('vid00001', '', w2.ref)).toEqual(H264);
    expect(seen).toHaveLength(2);
    // Not a video, or not a video kind: never probed.
    const w3 = await s.writePasteBytes('img00001', 'image', Buffer.from('H-image'));
    s.createPaste({ ...paste('img00001', w3), kind: 'image' });
    expect(seen).toHaveLength(2);
    // A staged version that never commits leaves nothing.
    const w4 = await s.writePasteBytes('vid00002', 'video', Buffer.from('H-orphan'));
    await s.removeBlob('vid00002', w4.ref, w4.storage);
    expect(s.getMedia('vid00002', '', w4.ref)).toBeNull();
    // Deleting the paste deletes its facts.
    await s.deletePaste('vid00001');
    expect(s.getMedia('vid00001', '', w2.ref)).toBeNull();
  });

  it('video attachments are probed; other attachments are not', async () => {
    const seen: string[] = [];
    const s = store(objects(), fakeProbe(seen));
    const w = await s.writePasteBytes('txt00001', 'text', Buffer.from('notes'));
    s.createPaste({ ...paste('txt00001', w), kind: 'text', filename: 'n.md', contentType: 'text/markdown' });
    const a = await s.addAttachmentStream('txt00001', 'clip.mov', '', [Buffer.from('H-mov')]);
    expect(s.getMedia('txt00001', 'clip.mov', a.blobRef)).toEqual(HEVC10);
    await s.addAttachmentStream('txt00001', 'pic.png', 'image/png', [Buffer.from('H-png')]);
    expect(seen).toHaveLength(1);
  });

  it('without a prober nothing is probed or stored', async () => {
    const s = store(objects(), null);
    const w = await s.writePasteBytes('vid00003', 'video', Buffer.from('H-video'));
    s.createPaste(paste('vid00003', w));
    expect(s.getMedia('vid00003', '', w.ref)).toBeNull();
  });
});

describe('media facts in the REST API and MCP (paste#9)', () => {
  it('create and GET return them for a video, flagged when many browsers cannot play it', async () => {
    newTestApp({}, { probe: fakeProbe() });
    const { body, contentType } = multipartBody([{ name: 'file', filename: 'clip.mp4', data: Buffer.from('H-video'), contentType: 'video/mp4' }]);
    const created = await json<PasteResp>(await call('POST', '/api/pastes', { body, headers: { 'Content-Type': contentType }, identity: ALICE_U1 }));
    expect(created.media).toEqual({ video_codec: 'hevc', codecs: 'hvc1.2.4.L120.B0', bit_depth: 10, width: 1920, height: 1080, audio_codec: 'aac', may_not_play_everywhere: 'HEVC 10-bit' });
    const got = await json<PasteResp>(await call('GET', `/api/pastes/${created.id}`, { identity: ALICE_U1 }));
    expect(got.media).toEqual(created.media);
    // Lists stay as they were.
    const list = await json<{ pastes: PasteResp[] }>(await call('GET', '/api/pastes', { identity: ALICE_U1 }));
    expect(list.pastes[0].media).toBeUndefined();
  });

  it('MCP upload_video and get_paste carry them, and the upload says it in words', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-media-mcp-'));
    const st = Store.open(dir, { probe: fakeProbe() });
    cleanups.push(() => { st.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const s = new McpServer({ store: st, publicUrl: 'http://test.local', maxBody: 10 << 20, issuer: 'https://gitlab.example.com' });
    const alice: Identity = { userId: 'u1', username: 'alice', email: '', name: '', avatarUrl: '', isAdmin: false, source: 'token', tokenScopes: ['read', 'write'] };
    const rpc = async (name: string, args: unknown) => {
      const res = await s.handle(new Request('http://test.local/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }), alice);
      return (JSON.parse(await res.text()) as { result: { content: { text: string }[]; structuredContent: Record<string, unknown> } }).result;
    };
    const up = await rpc('upload_video', { content: Buffer.from('H-video').toString('base64'), filename: 'clip.mp4', content_type: 'video/mp4' });
    expect(up.structuredContent.media).toMatchObject({ video_codec: 'hevc', may_not_play_everywhere: 'HEVC 10-bit' });
    expect(up.content[0].text).toMatch(/HEVC 10-bit video may not play in every browser/);
    const got = await rpc('get_paste', { id: up.structuredContent.id });
    expect(got.structuredContent.media).toEqual(up.structuredContent.media);
    const ok = await rpc('upload_video', { content: Buffer.from('A-video').toString('base64'), filename: 'ok.mp4', content_type: 'video/mp4' });
    expect(ok.structuredContent.media).toMatchObject({ video_codec: 'h264' });
    expect((ok.structuredContent.media as Record<string, unknown>).may_not_play_everywhere).toBeUndefined();
    expect(ok.content[0].text).not.toMatch(/may not play/);
  });
});
