// Go stdlib extension helpers + `file-type` binary content-type sniffing:
//   - mime.TypeByExtension → typeByExtension (Go 1.26 builtin table only)
//   - path/filepath.Ext    → goExt
//   - binary sniffing      → fileTypeFromBuffer / fileTypeFromFile + HTML/text fallback
import { fileTypeFromBuffer, fileTypeFromFile } from 'file-type';
//
// Why builtin-only: production ran on alpine:3.20 with no /etc/mime.types
// or shared-mime-info globs, so Go's TypeByExtension saw exactly this table
// (internal/storage/mime.go documents the same fact). Reading the host's
// mime database here would change stored content types.

const builtinTypesLower: Record<string, string> = {
  '.ai': 'application/postscript',
  '.apk': 'application/vnd.android.package-archive',
  '.apng': 'image/apng',
  '.avif': 'image/avif',
  '.bin': 'application/octet-stream',
  '.bmp': 'image/bmp',
  '.com': 'application/octet-stream',
  '.css': 'text/css; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ehtml': 'text/html; charset=utf-8',
  '.eml': 'message/rfc822',
  '.eps': 'application/postscript',
  '.exe': 'application/octet-stream',
  '.flac': 'audio/flac',
  '.gif': 'image/gif',
  '.gz': 'application/gzip',
  '.htm': 'text/html; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/vnd.microsoft.icon',
  '.ics': 'text/calendar; charset=utf-8',
  '.jfif': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.m4a': 'audio/mp4',
  '.mjs': 'text/javascript; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.oga': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.ogv': 'video/ogg',
  '.opus': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.pjp': 'image/jpeg',
  '.pjpeg': 'image/jpeg',
  '.png': 'image/png',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ps': 'application/postscript',
  '.rdf': 'application/rdf+xml',
  '.rtf': 'application/rtf',
  '.shtml': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.text': 'text/plain; charset=utf-8',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.txt': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.wasm': 'application/wasm',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm',
  '.webp': 'image/webp',
  '.xbl': 'text/xml; charset=utf-8',
  '.xbm': 'image/x-xbitmap',
  '.xht': 'application/xhtml+xml',
  '.xhtml': 'application/xhtml+xml',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xml': 'text/xml; charset=utf-8',
  '.xsl': 'text/xml; charset=utf-8',
  '.zip': 'application/zip',
};

/** Go mime.TypeByExtension: case-sensitive, then case-insensitive lookup. */
export function typeByExtension(ext: string): string {
  if (Object.hasOwn(builtinTypesLower, ext)) return builtinTypesLower[ext];
  const lower = ext.toLowerCase();
  return Object.hasOwn(builtinTypesLower, lower) ? builtinTypesLower[lower] : '';
}

/** Go filepath.Ext (unix): suffix from the final '.' in the last element. */
export function goExt(path: string): string {
  for (let i = path.length - 1; i >= 0 && path[i] !== '/'; i--) {
    if (path[i] === '.') return path.slice(i);
  }
  return '';
}

/** Go filepath.Base (unix). */
export function goBase(path: string): string {
  if (path === '') return '.';
  while (path.length > 0 && path.endsWith('/')) path = path.slice(0, -1);
  const i = path.lastIndexOf('/');
  if (i >= 0) path = path.slice(i + 1);
  return path === '' ? '/' : path;
}

// ---- Content-type sniffing (file-type + HTML/UTF-8 text fallback) ------

const SNIFF_LEN = 512;
const isWS = (x: number) => x === 0x09 || x === 0x0a || x === 0x0c || x === 0x0d || x === 0x20;
const isTagEnd = (x: number) => x === 0x20 || x === 0x3e;

const HTML_PREFIXES = [
  '<!DOCTYPE HTML', '<HTML', '<HEAD', '<SCRIPT', '<IFRAME', '<H1', '<DIV', '<FONT',
  '<TABLE', '<A', '<STYLE', '<TITLE', '<B', '<BODY', '<BR', '<P', '<!--',
].map((tag) => Uint8Array.from(tag, (c) => c.charCodeAt(0)));

function isHtmlPrefix(data: Uint8Array, first: number): boolean {
  const slice = data.subarray(first);
  for (const tag of HTML_PREFIXES) {
    if (slice.length < tag.length + 1) continue;
    let match = true;
    for (let i = 0; i < tag.length; i++) {
      let db = slice[i];
      if (tag[i] >= 0x41 && tag[i] <= 0x5a) db &= 0xdf;
      if (tag[i] !== db) {
        match = false;
        break;
      }
    }
    if (match && isTagEnd(slice[tag.length])) return true;
  }
  return false;
}

function sniffTextFallback(input: Uint8Array): string {
  const data = input.length > SNIFF_LEN ? input.subarray(0, SNIFF_LEN) : input;
  let first = 0;
  while (first < data.length && isWS(data[first])) first++;
  if (isHtmlPrefix(data, first)) return 'text/html; charset=utf-8';
  for (let i = first; i < data.length; i++) {
    const x = data[i];
    if (x <= 0x08 || x === 0x0b || (x >= 0x0e && x <= 0x1a) || (x >= 0x1c && x <= 0x1f)) {
      return 'application/octet-stream';
    }
  }
  return 'text/plain; charset=utf-8';
}

/** Detect content type via `file-type` for binary formats, with HTML/text fallback. */
export async function detectContentType(input: Uint8Array): Promise<string> {
  if (input.length === 0) return 'text/plain; charset=utf-8';
  const detected = await fileTypeFromBuffer(input);
  if (detected) return detected.mime;
  return sniffTextFallback(input);
}

/** Detect content type from a spooled file on disk, falling back to `head` text sniffing. */
export async function detectContentTypeFromFile(filePath: string, head: Uint8Array): Promise<string> {
  if (head.length === 0) return 'text/plain; charset=utf-8';
  try {
    const detected = await fileTypeFromFile(filePath);
    if (detected) return detected.mime;
  } catch {
    return detectContentType(head);
  }
  return sniffTextFallback(head);
}
