// What is inside a video the owner just picked, read in the browser before any upload (paste#9,
// operator 2026-10-10 design C2): the create form tags a file whose format many browsers cannot
// play. MP4 and QuickTime (ISO BMFF) only: the sample entry under moov/trak/mdia/minf/stbl/stsd
// names the codec, and its avcC/hvcC/av1C/vpcC box the profile and bit depth. Only the box
// headers and the moov box are read, wherever moov sits in the file. Anything else, or anything
// it cannot read, answers null; the server probes every upload anyway.

export interface SniffedVideo {
  codec: 'h264' | 'hevc' | 'av1' | 'vp9' | string;
  bitDepth?: number;
  /** H.264 profile_idc (100 High, 110 High 10, 122 High 4:2:2, 244 High 4:4:4). */
  profileIdc?: number;
}

/** Reads part of a file. */
export type ReadAt = (offset: number, length: number) => Promise<Uint8Array>;

const MAX_MOOV = 32 << 20;
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);

const u32 = (b: Uint8Array, o: number) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
const fourcc = (b: Uint8Array, o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

/** The top-level moov box's payload, or null. */
export async function moovOf(read: ReadAt, size: number): Promise<Uint8Array | null> {
  let off = 0;
  for (let i = 0; i < 64 && off + 8 <= size; i++) {
    const h = await read(off, 16);
    if (h.length < 8) return null;
    let len = u32(h, 0);
    const type = fourcc(h, 4);
    let head = 8;
    if (len === 1) {
      if (h.length < 16) return null;
      len = u32(h, 8) * 2 ** 32 + u32(h, 12);
      head = 16;
    } else if (len === 0) len = size - off;
    if (len < head) return null;
    if (type === 'moov') return len - head > MAX_MOOV ? null : read(off + head, len - head);
    off += len;
  }
  return null;
}

/** Walks boxes in `b` from `start` to `end`, descending into containers; returns the first stsd payload. */
function findStsd(b: Uint8Array, start: number, end: number): Uint8Array | null {
  let off = start;
  while (off + 8 <= end) {
    const len = u32(b, off);
    const type = fourcc(b, off + 4);
    if (len < 8 || off + len > end) return null;
    if (type === 'stsd') return b.subarray(off + 8, off + len);
    if (CONTAINERS.has(type)) {
      const r = findStsd(b, off + 8, off + len);
      if (r) return r;
    }
    off += len;
  }
  return null;
}

const CODEC: Record<string, string> = { avc1: 'h264', avc3: 'h264', hvc1: 'hevc', hev1: 'hevc', av01: 'av1', vp09: 'vp9' };

/** The first video sample entry in an stsd payload. */
export function sampleEntry(stsd: Uint8Array): SniffedVideo | null {
  // FullBox header (4) + entry_count (4), then entries.
  let off = 8;
  while (off + 8 <= stsd.length) {
    const len = u32(stsd, off);
    const type = fourcc(stsd, off + 4);
    if (len < 8 || off + len > stsd.length) return null;
    const codec = CODEC[type];
    if (codec) {
      const v: SniffedVideo = { codec };
      // VisualSampleEntry: 8 header + 78 bytes of fields, then its boxes.
      let c = off + 8 + 78;
      while (c + 8 <= off + len) {
        const cl = u32(stsd, c);
        const ct = fourcc(stsd, c + 4);
        if (cl < 8 || c + cl > off + len) break;
        const p = stsd.subarray(c + 8, c + cl);
        if (ct === 'hvcC' && p.length > 18) {
          v.bitDepth = (p[18] & 0x07) + 8;
          if (!v.bitDepth || (p[1] & 0x1f) === 2) v.bitDepth = Math.max(v.bitDepth, 10);
        } else if (ct === 'avcC' && p.length > 1) {
          v.profileIdc = p[1];
          v.bitDepth = 8;
          // High profiles carry bit_depth_luma_minus8 after the SPS/PPS lists.
          if ([100, 110, 122, 244].includes(p[1])) v.bitDepth = avcDepth(p) ?? (p[1] === 100 ? 8 : 10);
        } else if (ct === 'av1C' && p.length > 2) {
          const high = (p[2] & 0x40) !== 0;
          const twelve = (p[2] & 0x20) !== 0;
          v.bitDepth = high ? (twelve ? 12 : 10) : 8;
        } else if (ct === 'vpcC' && p.length > 6) {
          v.bitDepth = p[6] >> 4;
        }
        c += cl;
      }
      return v;
    }
    off += len;
  }
  return null;
}

/** bit_depth_luma_minus8 from an avcC's extension, when present. */
function avcDepth(p: Uint8Array): number | null {
  let o = 5;
  const nSps = p[o++] & 0x1f;
  for (let i = 0; i < nSps; i++) {
    if (o + 2 > p.length) return null;
    o += 2 + ((p[o] << 8) | p[o + 1]);
  }
  if (o >= p.length) return null;
  const nPps = p[o++];
  for (let i = 0; i < nPps; i++) {
    if (o + 2 > p.length) return null;
    o += 2 + ((p[o] << 8) | p[o + 1]);
  }
  // chroma_format (1), bit_depth_luma_minus8 (1): the low three bits.
  if (o + 1 >= p.length) return null;
  return (p[o + 1] & 0x07) + 8;
}

/** The video format of an MP4/QuickTime file, or null. */
export async function sniffVideo(read: ReadAt, size: number): Promise<SniffedVideo | null> {
  try {
    const moov = await moovOf(read, size);
    if (!moov) return null;
    const stsd = findStsd(moov, 0, moov.length);
    return stsd ? sampleEntry(stsd) : null;
  } catch {
    return null;
  }
}

/** sniffVideo over a File the owner picked. */
export function sniffFile(file: Blob): Promise<SniffedVideo | null> {
  return sniffVideo(async (o, n) => new Uint8Array(await file.slice(o, o + n).arrayBuffer()), file.size);
}

const NAMES: Record<string, string> = { h264: 'H.264', hevc: 'HEVC', av1: 'AV1', vp9: 'VP9' };

/**
 * The same verdict as the server's mayNotPlayEverywhere ($lib/server/media): HEVC, AV1, more
 * than 8 bits, H.264 4:2:2 or 4:4:4. null = plays almost everywhere, or unknown.
 */
export function mayNotPlayEverywhere(v: SniffedVideo | null): string | null {
  if (!v) return null;
  const deep = v.bitDepth && v.bitDepth > 8 ? ` ${v.bitDepth}-bit` : '';
  if (v.codec === 'hevc' || v.codec === 'av1') return NAMES[v.codec] + deep;
  if (deep) return (NAMES[v.codec] ?? v.codec.toUpperCase()) + deep;
  if (v.codec === 'h264' && (v.profileIdc === 122 || v.profileIdc === 244)) return `H.264 ${v.profileIdc === 122 ? 'High 4:2:2' : 'High 4:4:4 Predictive'}`;
  return null;
}
