// paste#6: S3ObjectStore.versions / restoreVersion. s3rver does not implement
// versioning (it answers NotImplemented), so these check what the store SENDS
// -- paging, exact-key filtering, the CopySource form -- with the client's
// send() stubbed. The bucket's side is proven by the restore drill.
import { CopyObjectCommand, ListObjectVersionsCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { S3ObjectStore } from './s3';

function store(reply: (cmd: unknown) => unknown) {
  const s = new S3ObjectStore({ endpoint: 'http://127.0.0.1:1', region: 'r', bucket: 'bkt', accessKeyId: 'a', secretAccessKey: 'b', forcePathStyle: true });
  const sent: unknown[] = [];
  (s as unknown as { client: { send: (c: unknown) => Promise<unknown> } }).client.send = async (c) => {
    sent.push(c);
    return reply(c);
  };
  return { s, sent };
}

describe('S3ObjectStore versions (paste#6)', () => {
  it('pages through every version and marker of exactly the key, newest first', async () => {
    const key = 'attachments/abc/a.png.0123456789abcdef';
    const at = (m: number) => new Date(Date.UTC(2026, 9, 9, 12, m));
    const pages = [
      {
        IsTruncated: true, NextKeyMarker: key, NextVersionIdMarker: 'v2',
        Versions: [{ Key: key, VersionId: 'v1', Size: 10, LastModified: at(1) }, { Key: key + '.other', VersionId: 'x', Size: 1, LastModified: at(9) }],
        DeleteMarkers: [{ Key: key, VersionId: 'v2', LastModified: at(3) }],
      },
      { IsTruncated: false, Versions: [{ Key: key, VersionId: 'v3', Size: 10, LastModified: at(2) }] },
    ];
    const { s, sent } = store(() => pages.shift());
    const v = await s.versions(key);
    expect(v.map((x) => [x.versionId, x.deleteMarker, x.size])).toEqual([['v2', true, 0], ['v3', false, 10], ['v1', false, 10]]);
    const inputs = sent.map((c) => (c as ListObjectVersionsCommand).input);
    expect(sent.every((c) => c instanceof ListObjectVersionsCommand)).toBe(true);
    expect(inputs[0]).toMatchObject({ Bucket: 'bkt', Prefix: key, KeyMarker: undefined, VersionIdMarker: undefined });
    expect(inputs[1]).toMatchObject({ Bucket: 'bkt', Prefix: key, KeyMarker: key, VersionIdMarker: 'v2' });
  });

  it('pages a read-only inventory within the requested prefix', async () => {
    const pages = [
      { IsTruncated: true, NextContinuationToken: 'next', Contents: [{ Key: 'pastes/a/a.ref' }] },
      { IsTruncated: false, Contents: [{ Key: 'pastes/b/b.ref' }, { Key: 'unrelated/key' }] },
    ];
    const { s, sent } = store(() => pages.shift());
    const keys = [];
    for await (const key of s.listKeys('pastes/')) keys.push(key);
    expect(keys).toEqual(['pastes/a/a.ref', 'pastes/b/b.ref']);
    expect(sent.every((c) => c instanceof ListObjectsV2Command)).toBe(true);
    expect(sent.map((c) => (c as ListObjectsV2Command).input)).toEqual([
      { Bucket: 'bkt', Prefix: 'pastes/', ContinuationToken: undefined },
      { Bucket: 'bkt', Prefix: 'pastes/', ContinuationToken: 'next' },
    ]);
  });

  it('restores by copying the version onto the same key, with an encoded CopySource', async () => {
    const { s, sent } = store(() => ({}));
    await s.restoreVersion('attachments/abc/a b+c.png.0123456789abcdef', 'ver/1+2');
    expect(sent[0]).toBeInstanceOf(CopyObjectCommand);
    expect((sent[0] as CopyObjectCommand).input).toEqual({
      Bucket: 'bkt',
      Key: 'attachments/abc/a b+c.png.0123456789abcdef',
      CopySource: 'bkt/attachments/abc/a%20b%2Bc.png.0123456789abcdef?versionId=ver%2F1%2B2',
    });
  });
});
