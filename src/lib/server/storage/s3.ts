// ObjectStore over an S3-compatible API (paste#21; Hetzner Object Storage in
// production). Bytes are streamed both ways: uploads read the staged file,
// downloads hand the response body straight to the HTTP response.
import fs from 'node:fs';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import type { ByteRange, ObjectStore, ObjectVersion } from './objects';
import { NotFoundError } from './types';
import { logUrl } from '../logging';

export interface S3Options {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  /** Maximum time for TCP/TLS connection setup (ms, default 10 s). */
  connectionTimeoutMs?: number;
  /** Maximum socket inactivity before aborting a stalled transfer (ms, default 30 s). */
  socketTimeoutMs?: number;
  /** Per-call deadline for metadata operations like head/delete/list (ms, default 30 s). */
  metadataTimeoutMs?: number;
}

const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;
const DEFAULT_SOCKET_TIMEOUT_MS = 30_000;
const DEFAULT_METADATA_TIMEOUT_MS = 30_000;

function isNotFound(e: unknown): boolean {
  if (e instanceof S3ServiceException) {
    return e.name === 'NotFound' || e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404;
  }
  return false;
}

export class S3ObjectStore implements ObjectStore {
  readonly describe: string;
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly metadataTimeoutMs: number;

  constructor(o: S3Options) {
    this.bucket = o.bucket;
    this.metadataTimeoutMs = o.metadataTimeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS;
    this.describe = `s3 ${logUrl(o.endpoint)} bucket ${o.bucket}`;
    this.client = new S3Client({
      endpoint: o.endpoint,
      region: o.region,
      forcePathStyle: o.forcePathStyle,
      credentials: { accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey },
      requestHandler: {
        connectionTimeout: o.connectionTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS,
        socketTimeout: o.socketTimeoutMs ?? DEFAULT_SOCKET_TIMEOUT_MS,
      },
      // Only the checksums an operation requires. The SDK's default adds
      // flexible (CRC) checksums that several S3-compatible stores reject;
      // integrity on upload comes from Content-MD5, which they all check.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  private metadataSignal(): AbortSignal {
    return AbortSignal.timeout(this.metadataTimeoutMs);
  }

  async put(key: string, srcPath: string, size: number, md5: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const body = fs.createReadStream(srcPath);
    try {
      await this.client.send(
        new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentLength: size, ContentMD5: md5 }),
        { abortSignal: signal },
      );
    } finally {
      body.destroy();
    }
  }

  async head(key: string): Promise<{ size: number } | null> {
    try {
      const r = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
        { abortSignal: this.metadataSignal() },
      );
      return { size: Number(r.ContentLength ?? 0) };
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  async get(key: string, range?: ByteRange): Promise<ReadableStream<Uint8Array>> {
    let r;
    try {
      r = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: range ? `bytes=${range.start}-${range.end}` : undefined }),
      );
    } catch (e) {
      if (isNotFound(e)) throw new NotFoundError();
      throw e;
    }
    if (!r.Body) throw new Error(`s3 get ${key}: empty response body`);
    return r.Body.transformToWebStream() as ReadableStream<Uint8Array>;
  }

  async delete(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
      { abortSignal: this.metadataSignal() },
    );
  }

  async *listKeys(prefix: string): AsyncIterable<string> {
    let token: string | undefined;
    for (;;) {
      const page = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }),
        { abortSignal: this.metadataSignal() },
      );
      for (const item of page.Contents ?? []) {
        if (item.Key?.startsWith(prefix)) yield item.Key;
      }
      if (!page.IsTruncated) break;
      if (!page.NextContinuationToken || page.NextContinuationToken === token) throw new Error('s3 listing did not advance');
      token = page.NextContinuationToken;
    }
  }

  async versions(key: string): Promise<ObjectVersion[]> {
    const out: ObjectVersion[] = [];
    let keyMarker: string | undefined;
    let versionMarker: string | undefined;
    for (;;) {
      const r = await this.client.send(
        new ListObjectVersionsCommand({ Bucket: this.bucket, Prefix: key, KeyMarker: keyMarker, VersionIdMarker: versionMarker }),
        { abortSignal: this.metadataSignal() },
      );
      // A prefix also matches longer keys; only this exact key counts.
      for (const v of r.Versions ?? []) {
        if (v.Key === key && v.VersionId) {
          out.push({
            versionId: v.VersionId,
            size: Number(v.Size ?? 0),
            deleteMarker: false,
            lastModified: v.LastModified ?? new Date(0),
          });
        }
      }
      for (const m of r.DeleteMarkers ?? []) {
        if (m.Key === key && m.VersionId) out.push({ versionId: m.VersionId, size: 0, deleteMarker: true, lastModified: m.LastModified ?? new Date(0) });
      }
      if (!r.IsTruncated) break;
      const nextKey = r.NextKeyMarker;
      const nextVersion = r.NextVersionIdMarker;
      if ((!nextKey && !nextVersion) || (nextKey === keyMarker && nextVersion === versionMarker)) {
        throw new Error('s3 version listing did not advance');
      }
      keyMarker = nextKey;
      versionMarker = nextVersion;
    }
    return out.sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime());
  }

  async restoreVersion(key: string, versionId: string): Promise<void> {
    // CopySource is "<bucket>/<url-encoded key>?versionId=…"; '/' stays literal.
    const source = `${this.bucket}/${key.split('/').map(encodeURIComponent).join('/')}?versionId=${encodeURIComponent(versionId)}`;
    await this.client.send(
      new CopyObjectCommand({ Bucket: this.bucket, Key: key, CopySource: source }),
      { abortSignal: this.metadataSignal() },
    );
  }
}
