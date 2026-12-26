// Can this browser decode a video? (paste#9.) `video/mp4` alone says nothing: a 10-bit HEVC MP4
// plays its sound with a black picture, and no error, where HEVC is not decodable. So the
// browser is asked about the exact codecs the server probed at upload (MediaCapabilities, else
// canPlayType); the player falls back when the answer is no, or when no picture arrives.

export type Playable = 'yes' | 'no' | 'unknown';

export interface DecodeAnswer {
  supported: boolean;
  smooth: boolean | null;
  powerEfficient: boolean | null;
}

/** MediaCapabilities when the browser has it, canPlayType otherwise; null when neither can tell. */
export async function decodeInfo(contentType: string, width = 1920, height = 1080): Promise<DecodeAnswer | null> {
  const mc = typeof navigator !== 'undefined' ? navigator.mediaCapabilities : undefined;
  if (mc?.decodingInfo) {
    try {
      // A video configuration takes exactly one codec: with the audio codec in the list too,
      // Chrome answers "not supported" even for H.264 + AAC. So ask about the video codec alone.
      const r = await mc.decodingInfo({ type: 'file', video: { contentType: videoOnly(contentType), width, height, bitrate: 5_000_000, framerate: 30 } });
      return { supported: r.supported, smooth: r.smooth, powerEfficient: r.powerEfficient };
    } catch {
      // A content type it cannot parse: fall through to canPlayType.
    }
  }
  if (typeof document === 'undefined') return null;
  const answer = document.createElement('video').canPlayType(contentType);
  return { supported: answer !== '', smooth: null, powerEfficient: null };
}

/** `video/mp4; codecs="avc1.64000a, mp4a.40.2"` -> `video/mp4; codecs="avc1.64000a"` (exported for tests). */
export function videoOnly(contentType: string): string {
  return contentType.replace(/codecs="([^",]+)[^"]*"/, 'codecs="$1"');
}

/** The video's own content type with its codecs, e.g. `video/mp4; codecs="hvc1.2.4.L120.B0"`. */
export async function playable(contentType: string | undefined, width?: number, height?: number): Promise<Playable> {
  if (!contentType || !contentType.includes('codecs=')) return 'unknown';
  const r = await decodeInfo(contentType, width, height);
  return r === null ? 'unknown' : r.supported ? 'yes' : 'no';
}

/** The formats the /codecs page checks, in the order shown. */
export const FORMATS: { id: string; label: string; contentType: string; note: string }[] = [
  { id: 'h264', label: 'H.264', contentType: 'video/mp4; codecs="avc1.640028"', note: 'Plays almost everywhere. What Convert produces.' },
  {
    id: 'hevc8',
    label: 'HEVC (H.265)',
    contentType: 'video/mp4; codecs="hvc1.1.6.L120.90"',
    note: 'iPhone and many cameras. Needs hardware support in Chrome and Edge; not in Firefox.',
  },
  { id: 'hevc10', label: 'HEVC 10-bit', contentType: 'video/mp4; codecs="hvc1.2.4.L120.B0"', note: 'iPhone HDR and Dolby Vision recordings.' },
  { id: 'vp9', label: 'VP9', contentType: 'video/webm; codecs="vp09.00.40.08"', note: 'Screen recorders and the web.' },
  { id: 'vp9-10', label: 'VP9 10-bit', contentType: 'video/webm; codecs="vp09.02.40.10"', note: 'HDR video on the web.' },
  { id: 'av1', label: 'AV1', contentType: 'video/mp4; codecs="av01.0.08M.08"', note: 'Newer; older devices have no hardware decoder.' },
  { id: 'av1-10', label: 'AV1 10-bit', contentType: 'video/mp4; codecs="av01.0.08M.10"', note: 'HDR AV1.' },
];
