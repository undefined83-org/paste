// paste#9: what ffprobe reads from real encodes, made here with ffmpeg (no fixtures in git,
// no private video). Skipped where ffmpeg is not installed; CI installs it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FFPROBE_PROTOCOL_WHITELIST,
  VIDEO_FORMAT_WHITELIST,
  factsFrom,
  mayNotPlayEverywhere,
  probeFile,
  runFfprobe,
  setFfprobePath,
} from './media';

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasFfmpeg)('probing real encodes (paste#9)', () => {
  let dir: string;
  const encode = (name: string, video: string[]) =>
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=1', '-f', 'lavfi', '-i', 'sine=duration=1', ...video, '-c:a', 'aac', '-shortest', '-y', path.join(dir, name)], { stdio: 'ignore' });

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-media-'));
    encode('h264.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p']);
    encode('hevc10.mp4', ['-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1', '-x265-params', 'log-level=error']);
    encode('hevc8.mp4', ['-c:v', 'libx265', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-x265-params', 'log-level=error']);
  }, 60_000);
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('H.264 + AAC: common, a codec string the browser can be asked about', async () => {
    const f = await probeFile(path.join(dir, 'h264.mp4'));
    expect(f).toMatchObject({ videoCodec: 'h264', codecTag: 'avc1', bitDepth: 8, width: 160, height: 120, audioCodec: 'aac' });
    expect(f!.codecs).toMatch(/^avc1\.64..[0-9a-f]{2}$/);
    expect(f!.contentType).toBe(`video/mp4; codecs="${f!.codecs}, mp4a.40.2"`);
    expect(mayNotPlayEverywhere(f)).toBeNull();
  });

  it('10-bit HEVC (the case that plays sound with a black picture): Main 10, flagged', async () => {
    const f = await probeFile(path.join(dir, 'hevc10.mp4'));
    expect(f).toMatchObject({ videoCodec: 'hevc', codecTag: 'hvc1', bitDepth: 10, profile: 'Main 10', codecs: expect.stringMatching(/^hvc1\.2\.4\.L\d+\.B0$/) });
    expect(mayNotPlayEverywhere(f)).toBe('HEVC 10-bit');
  });

  it('8-bit HEVC: Main, still flagged', async () => {
    const f = await probeFile(path.join(dir, 'hevc8.mp4'));
    expect(f).toMatchObject({ videoCodec: 'hevc', bitDepth: 8, codecs: expect.stringMatching(/^hvc1\.1\.6\.L\d+\.B0$/) });
    expect(mayNotPlayEverywhere(f)).toBe('HEVC');
  });

  it('a file that is not a video, or no ffprobe at all, is null and never throws', async () => {
    const txt = path.join(dir, 'x.mp4');
    fs.writeFileSync(txt, 'not a video');
    expect(await probeFile(txt)).toBeNull();
    expect(await probeFile(path.join(dir, 'missing.mp4'))).toBeNull();
  });

  it('rejects #EXTM3U HLS playlists and ffconcat scripts with zero outbound HTTP or local file reads', async () => {
    const hits: string[] = [];
    const srv = http.createServer((req, res) => {
      hits.push(req.url ?? '');
      res.writeHead(200);
      res.end('probe-hit');
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    try {
      const hlsMp4 = path.join(dir, 'evil.mp4');
      const hlsBody = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:10',
        '#EXTINF:10.0,',
        `http://127.0.0.1:${port}/ssrf.ts`,
        '#EXT-X-ENDLIST',
      ].join('\n');
      fs.writeFileSync(hlsMp4, hlsBody);
      const hlsM3u8 = path.join(dir, 'evil.m3u8');
      fs.writeFileSync(hlsM3u8, hlsBody);

      // ffconcat disguised as .mp4 pointing to a real sibling MP4 in the same directory.
      const concatMp4 = path.join(dir, 'concat.mp4');
      fs.writeFileSync(concatMp4, "ffconcat version 1.0\nfile 'h264.mp4'\n");

      expect(await probeFile(hlsMp4)).toBeNull();
      expect(await probeFile(hlsM3u8)).toBeNull();
      expect(await probeFile(concatMp4)).toBeNull();
      expect(await probeFile(`http://127.0.0.1:${port}/direct.mp4`)).toBeNull();
      expect(hits).toEqual([]);
    } finally {
      srv.closeAllConnections();
      await new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve())));
    }
  }, 30_000);
});

describe('probeFile whitelist arguments', () => {
  it('passes explicit -protocol_whitelist and -format_whitelist excluding network and playlist demuxers', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-probe-args-'));
    const log = path.join(dir, 'args.txt');
    const bin = path.join(dir, 'ffprobe');
    fs.writeFileSync(bin, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > "${log}"\nexit 1\n`);
    fs.chmodSync(bin, 0o755);
    setFfprobePath(bin);
    try {
      await probeFile('/tmp/example.mp4');
      const args = fs.readFileSync(log, 'utf8').trim().split('\n');
      const protoIdx = args.indexOf('-protocol_whitelist');
      const fmtIdx = args.indexOf('-format_whitelist');
      expect(protoIdx).toBeGreaterThan(-1);
      expect(fmtIdx).toBeGreaterThan(-1);
      expect(args[protoIdx + 1]).toBe(FFPROBE_PROTOCOL_WHITELIST);
      expect(args[fmtIdx + 1]).toBe(VIDEO_FORMAT_WHITELIST);
      const protos = args[protoIdx + 1].split(',');
      const fmts = args[fmtIdx + 1].split(',');
      for (const bad of ['http', 'https', 'tcp', 'tls', 'crypto', 'concat', 'data']) {
        expect(protos).not.toContain(bad);
      }
      for (const bad of ['hls', 'concat', 'dash', 'sdp', 'rtsp', 'webm_dash_manifest']) {
        expect(fmts).not.toContain(bad);
      }
    } finally {
      setFfprobePath('ffprobe');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('facts from ffprobe output (paste#9)', () => {
  it('reads rotation, skips cover-art streams, and leaves unknowns out', () => {
    const f = factsFrom({
      streams: [
        { codec_type: 'video', codec_name: 'mjpeg' },
        { codec_type: 'video', codec_name: 'vp9', pix_fmt: 'yuv420p10le', width: 1080, height: 1920, side_data_list: [{ rotation: -90 }] },
        { codec_type: 'audio', codec_name: 'opus' },
      ],
      format: { format_name: 'matroska,webm', duration: '12.345' },
    }, 'video/webm');
    expect(f).toEqual({ container: 'matroska,webm', videoCodec: 'vp9', pixFmt: 'yuv420p10le', bitDepth: 10, width: 1080, height: 1920, rotation: 90, durationSec: 12.3, audioCodec: 'opus', codecs: 'vp09.02.40.10', contentType: 'video/webm; codecs="vp09.02.40.10, opus"' });
    expect(mayNotPlayEverywhere(f)).toBe('VP9 10-bit');
    expect(factsFrom({ streams: [{ codec_type: 'audio', codec_name: 'aac' }] })).toBeNull();
  });
});

describe('pageMedia (paste#9)', () => {
  it('builds the browser content type from the paste MIME type and the probed codecs, with a label', async () => {
    const { pageMedia } = await import('./media');
    expect(pageMedia({ videoCodec: 'hevc', bitDepth: 10, width: 1920, height: 1080, codecs: 'hvc1.2.4.L120.B0', contentType: 'video/mp4; codecs="hvc1.2.4.L120.B0, mp4a.40.2"' }, 'video/quicktime'))
      .toEqual({ contentType: 'video/quicktime; codecs="hvc1.2.4.L120.B0, mp4a.40.2"', label: 'HEVC 10-bit', width: 1920, height: 1080 });
    expect(pageMedia({ videoCodec: 'h264', bitDepth: 8, codecs: 'avc1.640028', contentType: 'video/mp4; codecs="avc1.640028"' }, 'video/mp4')?.label).toBe('H.264');
    expect(pageMedia(null, 'video/mp4')).toBeNull();
  });
});

describe('runFfprobe', () => {
  it('an abort ends the wait though a descendant still holds the pipes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paste-probe-'));
    const bin = path.join(dir, 'ffprobe');
    fs.writeFileSync(bin, '#!/bin/sh\nsleep 3 &\nexec sleep 60\n');
    fs.chmodSync(bin, 0o755);
    const ac = new AbortController();
    const t0 = Date.now();
    const done = new Promise<void>((resolve) => runFfprobe(bin, [], { timeout: 30_000 }, ac.signal, () => resolve()));
    setTimeout(() => ac.abort(), 100);
    await done;
    expect(Date.now() - t0).toBeLessThan(2_000);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
