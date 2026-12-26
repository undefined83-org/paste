// Streaming multipart/form-data reader with Go mime/multipart semantics.
//
// Why not Request.formData(): (1) the WHATWG parser defaults a file part with
// no Content-Type header to "text/plain", where Go's header.Header.Get
// returns "" and the upload path sniffs; it keeps the raw filename, where
// Go's Part.FileName() applies filepath.Base; and (2) it buffers the whole
// body in memory. Go's ParseMultipartForm spilled large file parts to /tmp
// (prod mounts /tmp as an emptyDir for that), so a 50 MiB upload cost
// ~55 MB RSS. Here every file part streams to a per-request temp dir under
// os.tmpdir(); only its first 512 bytes (for sniffing) stay in memory.
// Callers must call form.cleanup() when done.
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse as parseContentDisposition } from 'content-disposition';
import { goBase } from './mime';

export interface FilePart {
  filename: string;
  contentType: string; // raw part header, '' when absent
  /** Temp file holding the part's bytes (removed by form.cleanup()). */
  path: string;
  size: number;
  /** First ≤512 bytes, for content sniffing. */
  head: Buffer;
}

export interface MultipartForm {
  values: Map<string, string[]>;
  files: Map<string, FilePart[]>;
  cleanup(): Promise<void>;
}

export class MultipartError extends Error {}

/** Go's multipart limit on a part's header block (maxMIMEHeaderSize). */
const MAX_HEADER_BYTES = 10 << 20;
/** Cumulative memory cap across all non-file fields in one multipart request. */
export const MAX_VALUE_BYTES = 20 << 20;
/** Buffer small file-part writes before flushing via async FileHandle.write. */
const FILE_WRITE_BUF_BYTES = 64 << 10;

/** Parameters of a Content-Type header like `multipart/form-data; boundary="---x"`. */
function parseContentTypeParams(v: string): { value: string; params: Record<string, string> } {
  const parts: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (c === '"' && v[i - 1] !== '\\') q = !q;
    if (c === ';' && !q) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  parts.push(cur);
  const params: Record<string, string> = {};
  for (const p of parts.slice(1)) {
    const eq = p.indexOf('=');
    if (eq < 0) continue;
    const k = p.slice(0, eq).trim().toLowerCase();
    let val = p.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) val = val.slice(1, -1).replace(/\\(.)/g, '$1');
    if (!(k in params)) params[k] = val;
  }
  return { value: parts[0].trim().toLowerCase(), params };
}

export function boundaryOf(contentType: string | null): string {
  if (!contentType) return '';
  const { value, params } = parseContentTypeParams(contentType);
  if (value !== 'multipart/form-data' && value !== 'multipart/mixed') return '';
  return params['boundary'] ?? '';
}

type FileSink = {
  kind: 'file';
  name: string;
  part: FilePart;
  fh: fsp.FileHandle;
  pending: Buffer[];
  pendingBytes: number;
};

type Sink =
  | { kind: 'skip' }
  | { kind: 'value'; name: string; chunks: Buffer[] }
  | FileSink;

async function writeAll(fh: fsp.FileHandle, data: Buffer): Promise<void> {
  let off = 0;
  while (off < data.length) {
    const { bytesWritten } = await fh.write(data, off, data.length - off);
    off += bytesWritten;
  }
}

async function writeBuffers(fh: fsp.FileHandle, buffers: Buffer[], totalBytes: number): Promise<void> {
  if (buffers.length === 0 || totalBytes === 0) return;
  if (buffers.length === 1) {
    await writeAll(fh, buffers[0]);
    return;
  }
  // Keep each writev well below POSIX IOV_MAX (typically 1024).
  if (buffers.length > 64) {
    await writeAll(fh, Buffer.concat(buffers, totalBytes));
    return;
  }
  let idx = 0;
  let off = 0;
  while (idx < buffers.length) {
    const slice = off === 0
      ? buffers.slice(idx)
      : [buffers[idx].subarray(off), ...buffers.slice(idx + 1)];
    const { bytesWritten } = await fh.writev(slice);
    let rem = bytesWritten;
    while (rem > 0 && idx < buffers.length) {
      const avail = buffers[idx].length - off;
      if (rem >= avail) {
        rem -= avail;
        idx++;
        off = 0;
      } else {
        off += rem;
        rem = 0;
      }
    }
  }
}

async function flushFileSink(sink: FileSink): Promise<void> {
  if (sink.pendingBytes === 0) return;
  const buffers = sink.pending;
  const total = sink.pendingBytes;
  sink.pending = [];
  sink.pendingBytes = 0;
  await writeBuffers(sink.fh, buffers, total);
}

/**
 * Parse a multipart body from a stream. Throws MultipartError for malformed
 * bodies and rethrows stream errors (e.g. the body-size limit) as-is.
 */
export async function parseMultipartStream(
  src: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
  boundary: string,
  opts: { maxValueBytes?: number } = {},
): Promise<MultipartForm> {
  const maxValueBytes = opts.maxValueBytes ?? MAX_VALUE_BYTES;
  let tmpDir: string | null = null;
  const openHandles = new Set<fsp.FileHandle>();
  const form: MultipartForm = {
    values: new Map(),
    files: new Map(),
    async cleanup(): Promise<void> {
      const handles = [...openHandles];
      openHandles.clear();
      for (const fh of handles) {
        try {
          await fh.close();
        } catch {
          /* already closed */
        }
      }
      const dir = tmpDir;
      tmpDir = null;
      if (dir) {
        await fsp.rm(dir, { recursive: true, force: true });
      }
    },
  };
  // A leading CRLF makes the first delimiter look like every other one.
  const delim = Buffer.from('\r\n--' + boundary);
  let buf: Buffer = Buffer.from('\r\n');
  type State = 'preamble' | 'boundaryLine' | 'headers' | 'body' | 'done';
  let state = 'preamble' as State;
  let sink: Sink = { kind: 'skip' };
  let fileSeq = 0;
  let totalValueBytes = 0;

  const write = async (data: Buffer): Promise<void> => {
    if (data.length === 0) return;
    if (sink.kind === 'value') {
      totalValueBytes += data.length;
      if (totalValueBytes > maxValueBytes) throw new MultipartError('message too large');
      sink.chunks.push(Buffer.from(data));
    } else if (sink.kind === 'file') {
      const p = sink.part;
      if (p.head.length < 512) p.head = Buffer.concat([p.head, data.subarray(0, 512 - p.head.length)]);
      p.size += data.length;
      const total = sink.pendingBytes + data.length;
      if (total >= FILE_WRITE_BUF_BYTES) {
        const buffers = sink.pending;
        buffers.push(data);
        sink.pending = [];
        sink.pendingBytes = 0;
        await writeBuffers(sink.fh, buffers, total);
        return;
      }
      sink.pending.push(Buffer.from(data));
      sink.pendingBytes = total;
    }
  };

  const finishPart = async (): Promise<void> => {
    if (sink.kind === 'value') {
      const list = form.values.get(sink.name) ?? [];
      list.push(Buffer.concat(sink.chunks).toString('utf8'));
      form.values.set(sink.name, list);
    } else if (sink.kind === 'file') {
      await flushFileSink(sink);
      const fh = sink.fh;
      try {
        await fh.close();
      } finally {
        openHandles.delete(fh);
      }
      const list = form.files.get(sink.name) ?? [];
      list.push(sink.part);
      form.files.set(sink.name, list);
    }
    sink = { kind: 'skip' };
  };

  const startPart = async (headerBlock: string): Promise<void> => {
    const headers = new Map<string, string>();
    for (const line of headerBlock.split('\r\n')) {
      const c = line.indexOf(':');
      if (c > 0) {
        const k = line.slice(0, c).trim().toLowerCase();
        if (!headers.has(k)) headers.set(k, line.slice(c + 1).trim());
      }
    }
    sink = { kind: 'skip' };
    const cd = headers.get('content-disposition');
    if (!cd) return;
    let parsed;
    try {
      parsed = parseContentDisposition(cd, { multipart: true });
    } catch {
      return;
    }
    if (parsed.type !== 'form-data') return;
    const name = parsed.parameters.name ?? '';
    if (name === '') return;
    const rawFilename = parsed.parameters.filename ?? '';
    const filename = rawFilename === '' ? '' : goBase(rawFilename);
    if (filename === '') {
      sink = { kind: 'value', name, chunks: [] };
      return;
    }
    if (!tmpDir) tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paste-multipart-'));
    const p = path.join(tmpDir, String(fileSeq++));
    const fh = await fsp.open(p, 'wx', 0o600);
    openHandles.add(fh);
    sink = {
      kind: 'file',
      name,
      fh,
      pending: [],
      pendingBytes: 0,
      part: { filename, contentType: headers.get('content-type') ?? '', path: p, size: 0, head: Buffer.alloc(0) },
    };
  };

  // Advance the state machine over `buf`; returns when more input is needed.
  const step = async (): Promise<void> => {
    for (;;) {
      if (state === 'done') return;
      if (state === 'preamble' || state === 'body') {
        const i = buf.indexOf(delim);
        if (i < 0) {
          // Keep a tail that could be the start of a delimiter.
          const keep = Math.min(buf.length, delim.length - 1);
          if (state === 'body') await write(buf.subarray(0, buf.length - keep));
          buf = buf.subarray(buf.length - keep);
          return;
        }
        if (state === 'body') {
          await write(buf.subarray(0, i));
          await finishPart();
        }
        buf = buf.subarray(i + delim.length);
        state = 'boundaryLine';
        continue;
      }
      if (state === 'boundaryLine') {
        if (buf.length < 2) return;
        if (buf[0] === 0x2d && buf[1] === 0x2d) { state = 'done'; return; }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) {
          if (buf.length > 1024) throw new MultipartError('NextPart: EOF');
          return;
        }
        buf = buf.subarray(nl + 2);
        state = 'headers';
        continue;
      }
      if (state === 'headers') {
        if (buf.length >= 2 && buf[0] === 0x0d && buf[1] === 0x0a) {
          await startPart('');
          buf = buf.subarray(2);
          state = 'body';
          continue;
        }
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) {
          if (buf.length > MAX_HEADER_BYTES) throw new MultipartError('NextPart: message too large');
          return;
        }
        await startPart(buf.subarray(0, end).toString('utf8'));
        buf = buf.subarray(end + 4);
        state = 'body';
        continue;
      }
    }
  };

  try {
    const it = Symbol.asyncIterator in (src as object)
      ? (src as AsyncIterable<Uint8Array>)
      : streamIter(src as ReadableStream<Uint8Array>);
    for await (const chunk of it) {
      if ((state as State) === 'done') continue; // drain epilogue
      const c = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (buf.length === 0) {
        buf = c;
      } else if (
        (state === 'body' || state === 'preamble')
        && buf.length < delim.length
        && c.length >= delim.length
      ) {
        // Hot path: `buf` is only the short tail kept for a delimiter that
        // might straddle chunks. Check just the seam instead of copying the
        // whole chunk onto it (a 50 MB upload would otherwise allocate
        // ~50 MB of short-lived buffers).
        const seam = Buffer.concat([buf, c.subarray(0, delim.length)]);
        if (seam.indexOf(delim) >= 0) {
          buf = Buffer.concat([buf, c]);
        } else {
          if (state === 'body') await write(buf);
          buf = c;
        }
      } else {
        buf = Buffer.concat([buf, c]);
      }
      await step();
    }
    if ((state as State) !== 'done') throw new MultipartError('NextPart: EOF');
    return form;
  } catch (e) {
    await form.cleanup();
    throw e;
  }
}

async function* streamIter(s: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  const r = s.getReader();
  try {
    for (;;) {
      const { done, value } = await r.read();
      if (done) return;
      yield value;
    }
  } finally {
    r.releaseLock();
  }
}

/** Parse a complete in-memory body (tests, small callers). */
export function parseMultipart(
  body: Buffer,
  boundary: string,
  opts: { maxValueBytes?: number } = {},
): Promise<MultipartForm> {
  return parseMultipartStream((async function* () { yield body; })(), boundary, opts);
}

/**
 * r.FormValue(key) after ParseMultipartForm: URL query values precede the
 * multipart values in r.Form.
 */
export function formValue(url: URL, form: MultipartForm | null, key: string): string {
  const q = url.searchParams.getAll(key);
  if (q.length > 0) return q[0];
  return form?.values.get(key)?.[0] ?? '';
}
