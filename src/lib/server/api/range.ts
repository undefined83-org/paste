// HTTP Range for the blob-serve routes (paste#21, paste#81; RFC 9110 section 14).
// Video seeking needs it, on either storage backend. One range per request:
// a multi-range request is answered with the whole body (200), which the
// RFC allows and every player copes with.
import { parse as parseRange } from 'range-parser';
import type { ByteRange } from '#lib/server/storage/index.ts';

export type RangeDecision =
  | { kind: 'full' }
  | { kind: 'partial'; range: ByteRange }
  | { kind: 'unsatisfiable' };

const FULL: RangeDecision = { kind: 'full' };

/**
 * Decides how to answer `Range` for a body of `size` bytes. A missing,
 * malformed or multi-range header is ignored (full body); a well-formed
 * range that cannot be satisfied is unsatisfiable (416). `ifRange` is the
 * If-Range header and `etag` the current entity tag ('' when the route has
 * none): a mismatch, or a date, also means the full body.
 */
export function decideRange(header: string | null, size: number, ifRange: string | null = null, etag = ''): RangeDecision {
  if (header === null) return FULL;
  if (ifRange !== null && (etag === '' || ifRange.trim() !== etag)) return FULL;
  const parsed = parseRange(size, header);
  if (parsed.code === 1 || parsed.type !== 'bytes') return FULL;
  if (parsed.code === 2 || size === 0 || parsed.ranges.length === 0) return { kind: 'unsatisfiable' };
  if (parsed.ranges.length !== 1) return FULL;
  return { kind: 'partial', range: parsed.ranges[0] };
}

/**
 * The status and headers for a decision. Adds Accept-Ranges, and for a
 * partial answer the Content-Range and the slice's Content-Length; for 416
 * the `bytes *` form and no body.
 */
export function rangeHeaders(d: RangeDecision, size: number, headers: Record<string, string>): number {
  headers['Accept-Ranges'] = 'bytes';
  switch (d.kind) {
    case 'full':
      headers['Content-Length'] = String(size);
      return 200;
    case 'partial':
      headers['Content-Range'] = `bytes ${d.range.start}-${d.range.end}/${size}`;
      headers['Content-Length'] = String(d.range.end - d.range.start + 1);
      return 206;
    case 'unsatisfiable':
      headers['Content-Range'] = `bytes */${size}`;
      headers['Content-Length'] = '0';
      return 416;
  }
}
