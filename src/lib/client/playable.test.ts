// paste#9: the browser-side check. decodingInfo takes one codec per configuration, so the
// audio codec is dropped from what it is asked (with it, Chrome says H.264 + AAC is unsupported).
import { describe, expect, it } from 'vitest';
import { FORMATS, videoOnly } from './playable';

describe('playable (paste#9)', () => {
  it('asks MediaCapabilities about the video codec alone', () => {
    expect(videoOnly('video/mp4; codecs="avc1.64000a, mp4a.40.2"')).toBe('video/mp4; codecs="avc1.64000a"');
    expect(videoOnly('video/webm; codecs="vp09.02.40.10, opus"')).toBe('video/webm; codecs="vp09.02.40.10"');
    expect(videoOnly('video/mp4; codecs="hvc1.2.4.L120.B0"')).toBe('video/mp4; codecs="hvc1.2.4.L120.B0"');
  });
  it('the /codecs list asks about one codec each, H.264 first', () => {
    expect(FORMATS[0].id).toBe('h264');
    for (const f of FORMATS) expect(f.contentType).toMatch(/^video\/(mp4|webm); codecs="[^",]+"$/);
  });
});
