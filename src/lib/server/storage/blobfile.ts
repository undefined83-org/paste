// An opened blob/attachment file (Go returned *os.File). Holding the fd
// means the bytes stay readable even if the version is unlinked after open,
// exactly like an open *os.File.
import fs from 'node:fs';
import type { ByteRange } from './objects';

export class BlobFile {
  private closed = false;

  constructor(
    readonly fd: number,
    readonly path: string,
    readonly size: number,
  ) {}

  static open(path: string): BlobFile {
    const fd = fs.openSync(path, 'r');
    try {
      const st = fs.fstatSync(fd);
      return new BlobFile(fd, path, st.size);
    } catch (e) {
      fs.closeSync(fd);
      throw e;
    }
  }

  /** Reads the whole file (from offset 0) into memory. */
  readAll(): Buffer {
    return this.readHead(this.size);
  }

  /** Reads up to n bytes from offset 0 (Go: io.LimitReader(f, n)). */
  readHead(n: number): Buffer {
    const want = Math.max(0, Math.min(n, this.size));
    const buf = Buffer.alloc(want);
    let off = 0;
    while (off < want) {
      const r = fs.readSync(this.fd, buf, off, want - off, off);
      if (r === 0) break;
      off += r;
    }
    return off === want ? buf : buf.subarray(0, off);
  }

  /**
   * A web ReadableStream over the file, or over `range` of it (inclusive
   * ends); closes the fd when the stream ends, errors, or is cancelled.
   * Don't call close() yourself after using this.
   */
  stream(chunkSize = 64 * 1024, range?: ByteRange): ReadableStream<Uint8Array> {
    let pos = range ? range.start : 0;
    const end = range ? range.end + 1 : Infinity;
    return new ReadableStream<Uint8Array>({
      pull: (controller) => {
        try {
          const want = Math.min(chunkSize, end - pos);
          const buf = Buffer.alloc(Math.max(want, 0));
          const r = want > 0 ? fs.readSync(this.fd, buf, 0, want, pos) : 0;
          if (r === 0) {
            this.close();
            controller.close();
            return;
          }
          pos += r;
          controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, r));
        } catch (e) {
          this.close();
          controller.error(e);
        }
      },
      cancel: () => this.close(),
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      fs.closeSync(this.fd);
    } catch {
      // already closed
    }
  }
}
