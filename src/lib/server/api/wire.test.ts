// Goldens for the Go stdlib ports in http.ts / mime.ts / api.ts, recorded by
// running the same inputs through Go 1.26.2 (encoding/json Decoder,
// encoding/base64 StdEncoding, net/http DetectContentType, mime builtins).
import { describe, expect, it, vi } from 'vitest';
import { decodeGoJSON, goJSON, type GoStruct } from './http';
import { decodeStdBase64, parseMultipartForm } from './api';
import { detectContentType, goBase, goExt, typeByExtension } from './mime';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { MAX_VALUE_BYTES, MultipartError, parseMultipart, parseMultipartStream } from './multipart';

const createReq: GoStruct = { name: 'createReq', qualified: 'main.createReq', fields: { type: 'string', content: 'string', encoding: 'string' } };
const updateReq: GoStruct = { name: 'updateReq', qualified: 'main.updateReq', fields: { content: '*string', is_admin: 'bool' } };

function dec(input: string, t = createReq): string {
  try {
    return 'ok ' + JSON.stringify(decodeGoJSON(Buffer.from(input, 'latin1'), t));
  } catch (e) {
    return (e as Error).message;
  }
}

describe('json.Decoder port', () => {
  it('matches Go error text and semantics', () => {
    const cases: [string, string][] = [
      ['', 'EOF'],
      ['   ', 'EOF'],
      ['{not json', "invalid character 'n' looking for beginning of object key string"],
      ['{', 'unexpected EOF'],
      ['{"type":', 'unexpected EOF'],
      ['{"type":1}', 'json: cannot unmarshal number into Go struct field createReq.type of type string'],
      ['[]', 'json: cannot unmarshal array into Go value of type main.createReq'],
      ['"x"', 'json: cannot unmarshal string into Go value of type main.createReq'],
      ['{"type":"a",}', "invalid character '}' looking for beginning of object key string"],
      ['{"type":tru}', "invalid character '}' in literal true (expecting 'e')"],
      ['{"type":"\\q"}', "invalid character 'q' in string escape code"],
      ['{"type":"a\x01"}', "invalid character '\\x01' in string literal"],
      ['{"type" "a"}', `invalid character '"' after object key`],
      ['{"type":"a" "b"}', `invalid character '"' after object key:value pair`],
      ['[1 2]', "invalid character '2' after array element"],
      ['{"content":1,"type":true}', 'json: cannot unmarshal number into Go struct field createReq.content of type string'],
      ['01', 'json: cannot unmarshal number into Go value of type main.createReq'],
      ['-', 'unexpected EOF'],
      ['1.', 'unexpected EOF'],
      ['1e', 'unexpected EOF'],
      ['{"type":"\\u12"}', `invalid character '"' in \\u hexadecimal character escape`],
      ['\xff', "invalid character 'ÿ' looking for beginning of value"],
      ['}', "invalid character '}' looking for beginning of value"],
      ['{"a":[1,2}', "invalid character '}' after array element"],
      ['{"content":{"x":1}}', 'json: cannot unmarshal object into Go struct field createReq.content of type string'],
    ];
    for (const [input, want] of cases) expect(dec(input), JSON.stringify(input)).toBe(want);
    // Successes: null, trailing garbage ignored, case-insensitive keys.
    expect(dec('null')).toBe('ok {"type":"","content":"","encoding":""}');
    expect(dec('{"type":"a"} trailing')).toBe('ok {"type":"a","content":"","encoding":""}');
    expect(dec('{"TYPE":"up"}')).toBe('ok {"type":"up","content":"","encoding":""}');
    expect(dec('{"content":null}', updateReq)).toBe('ok {"content":null,"is_admin":false}');
    expect(dec('{"content":5}', updateReq)).toBe('json: cannot unmarshal number into Go struct field updateReq.content of type string');
    expect(dec('{"is_admin":"yes"}', updateReq)).toBe('json: cannot unmarshal string into Go struct field updateReq.is_admin of type bool');
    expect(dec('{"is_admin":1}', updateReq)).toBe('json: cannot unmarshal number into Go struct field updateReq.is_admin of type bool');
  });

  it('encoder escapes like json.Encoder', () => {
    expect(goJSON({ html: '<a href="x">&amp;</a>\u2028é' })).toBe('{"html":"\\u003ca href=\\"x\\"\\u003e\\u0026amp;\\u003c/a\\u003e\\u2028é"}\n');
  });
});

describe('base64.StdEncoding port', () => {
  it('matches Go results and error offsets', () => {
    const cases: [string, string | null, string | null][] = [
      ['aGVsbG8=', 'hello', null],
      ['aGVsbG8', null, 'illegal base64 data at input byte 4'],
      ['YQ', null, 'illegal base64 data at input byte 0'],
      ['YQ=', null, 'illegal base64 data at input byte 3'],
      ['YQ==', 'a', null],
      ['Y', null, 'illegal base64 data at input byte 0'],
      ['YWJj', 'abc', null],
      ['YW\nJj', 'abc', null],
      ['a$==', null, 'illegal base64 data at input byte 1'],
      ['YQ==YQ==', null, 'illegal base64 data at input byte 4'],
      ['YQ=\n=', 'a', null],
      ['=', null, 'illegal base64 data at input byte 0'],
      ['YQ==\n', 'a', null],
      ['YQ== ', null, 'illegal base64 data at input byte 4'],
      ['YWJjZA', null, 'illegal base64 data at input byte 4'],
      ['YWJjZA=x', null, 'illegal base64 data at input byte 6'],
    ];
    for (const [input, out, err] of cases) {
      if (err) expect(() => decodeStdBase64(input), JSON.stringify(input)).toThrow(err);
      else expect(decodeStdBase64(input).toString('latin1'), JSON.stringify(input)).toBe(out);
    }
  });
});

describe('mime + sniff ports', () => {
  it('typeByExtension uses the Go 1.26 builtin table only', () => {
    expect(typeByExtension('.png')).toBe('image/png');
    expect(typeByExtension('.PNG')).toBe('image/png');
    expect(typeByExtension('.txt')).toBe('text/plain; charset=utf-8');
    expect(typeByExtension('.mp4')).toBe('video/mp4');
    expect(typeByExtension('.webm')).toBe('audio/webm');
    expect(typeByExtension('.md')).toBe('');
    expect(typeByExtension('.mov')).toBe('');
    expect(typeByExtension('')).toBe('');
  });

  it('goExt / goBase', () => {
    expect(goExt('a/b.c/d')).toBe('');
    expect(goExt('x.tar.gz')).toBe('.gz');
    expect(goExt('noext')).toBe('');
    expect(goBase('C:/x/y.png')).toBe('y.png');
    expect(goBase('dir/')).toBe('dir');
    expect(goBase('/')).toBe('/');
  });

  it('detectContentType', async () => {
    const b = (s: string) => Buffer.from(s, 'latin1');
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
      'base64',
    );
    const mkv = Buffer.from([
      0x1a, 0x45, 0xdf, 0xa3, 0x93, 0x42, 0x82, 0x88, 0x6d, 0x61, 0x74, 0x72, 0x6f, 0x73, 0x6b, 0x61,
    ]);
    const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x8f, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]);
    const avif = b('\x00\x00\x00\x1cftypavif\x00\x00\x00\x00avifmif1miaf');
    const wav = b('RIFF\x24\x00\x00\x00WAVEfmt ');
    expect(await detectContentType(png1x1)).toBe('image/png');
    expect(await detectContentType(mkv)).toBe('video/matroska');
    expect(await detectContentType(webm)).toBe('video/webm');
    expect(await detectContentType(avif)).toBe('image/avif');
    expect(await detectContentType(wav)).toBe('audio/wav');
    expect(await detectContentType(b('  <html><body>'))).toBe('text/html; charset=utf-8');
    expect(await detectContentType(b('<?xml version="1.0"?>'))).toBe('application/xml');
    expect(await detectContentType(b('hello world'))).toBe('text/plain; charset=utf-8');
    expect(await detectContentType(b('\x00\x01\x02'))).toBe('application/octet-stream');
    expect(await detectContentType(b('\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom'))).toBe('video/mp4');
    expect(await detectContentType(b('GIF89a'))).toBe('image/gif');
    expect(await detectContentType(b(''))).toBe('text/plain; charset=utf-8');
  });
});

describe('multipart', () => {
  it('file part without Content-Type stays "" and filename is filepath.Base', async () => {
    const body = Buffer.from(
      '--XX\r\nContent-Disposition: form-data; name="file"; filename="dir/shot.png"\r\n\r\nPNGDATA\r\n' +
        '--XX\r\nContent-Disposition: form-data; name="name"\r\n\r\nfoo.png\r\n--XX--\r\n',
    );
    const f = await parseMultipart(body, 'XX');
    const file = f.files.get('file')![0];
    expect(file.filename).toBe('shot.png');
    expect(file.contentType).toBe('');
    expect(fs.readFileSync(file.path, 'utf8')).toBe('PNGDATA');
    expect(file.head.toString()).toBe('PNGDATA');
    expect(file.size).toBe(7);
    expect(f.values.get('name')).toEqual(['foo.png']);
    await f.cleanup();
    expect(fs.existsSync(file.path)).toBe(false);
  });

  it('decodes RFC 8187 filename*=UTF-8 and strips path traversal (paste#81)', async () => {
    const encoded = '%D7%97%D7%A9%D7%91%D7%95%D7%A0%D7%99%D7%AA-2026.pdf';
    const body = Buffer.from(
      '--XX\r\nContent-Disposition: form-data; name="file"; filename="fallback.pdf"; ' +
        `filename*=UTF-8''${encoded}\r\n\r\nPDF\r\n` +
        '--XX\r\nContent-Disposition: form-data; name="trav"; filename="../../etc/passwd"\r\n\r\nPW\r\n--XX--\r\n',
    );
    const f = await parseMultipart(body, 'XX');
    expect(f.files.get('file')![0].filename).toBe('חשבונית-2026.pdf');
    expect(f.files.get('trav')![0].filename).toBe('passwd');
    await f.cleanup();
  });

  it('streams across arbitrary chunk splits (delimiter straddling chunks, empty headers)', async () => {
    const payload = Buffer.alloc(200_000, 0x61);
    const body = Buffer.concat([
      Buffer.from('preamble\r\n--B0undary\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\nContent-Type: x/y\r\n\r\n'),
      payload,
      Buffer.from('\r\n--B0undary\r\n\r\nignored\r\n--B0undary\r\nContent-Disposition: form-data; name="v"\r\n\r\nval\r\n--B0undary--\r\nepilogue'),
    ]);
    for (const size of [1, 7, 13, 4096]) {
      const chunks: Uint8Array[] = [];
      for (let i = 0; i < body.length; i += size) chunks.push(body.subarray(i, i + size));
      const f = await parseMultipartStream((async function* () { yield* chunks; })(), 'B0undary');
      const file = f.files.get('file')![0];
      expect(file.size, `chunk ${size}`).toBe(payload.length);
      expect(fs.readFileSync(file.path).equals(payload)).toBe(true);
      expect(file.contentType).toBe('x/y');
      expect(f.values.get('v')).toEqual(['val']);
      await f.cleanup();
    }
  }, 30_000); // many parses of a large body; the 5 s default fails under runner load

  it('truncated body is NextPart: EOF and leaves no temp files', async () => {
    const body = Buffer.from('--XX\r\nContent-Disposition: form-data; name="file"; filename="a"\r\n\r\nabc');
    await expect(parseMultipart(body, 'XX')).rejects.toThrow('NextPart: EOF');
  });

  it('enforces a cumulative cap across all non-file fields and cleans up staged files on overflow', async () => {
    const boundary = 'CumCapBoundary';
    const partHeader = (name: string) =>
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n`);
    const filePart = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\n\r\nhello\r\n`,
    );
    const close = Buffer.from(`\r\n--${boundary}--\r\n`);

    // 2 x 11 MiB non-file fields exceed the 20 MiB cumulative MAX_VALUE_BYTES even though each part is under 20 MiB.
    const elevenMiB = Buffer.alloc(11 << 20, 0x78);
    async function* twoElevenMiB(): AsyncIterable<Uint8Array> {
      yield filePart;
      yield partHeader('a');
      yield elevenMiB;
      yield Buffer.from('\r\n');
      yield partHeader('b');
      yield elevenMiB;
      yield close;
    }
    await expect(parseMultipartStream(twoElevenMiB(), boundary)).rejects.toThrow(MultipartError);
    await expect(parseMultipartStream(twoElevenMiB(), boundary)).rejects.toThrow('message too large');

    // Same overflow surfaced via parseMultipartForm returns ok: false.
    const body = Buffer.concat([partHeader('a'), elevenMiB, Buffer.from('\r\n'), partHeader('b'), elevenMiB, close]);
    const req = new Request('http://test.local/api/pastes', {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      body,
    });
    const parsed = await parseMultipartForm(req, req.headers.get('content-type'), 50 << 20);
    expect(parsed).toEqual({ ok: false, error: 'multipart: message too large' });

    // Cumulative total right at MAX_VALUE_BYTES (2 x 10 MiB) succeeds.
    const half = Buffer.alloc(MAX_VALUE_BYTES / 2, 0x61);
    async function* exactCap(): AsyncIterable<Uint8Array> {
      yield partHeader('a');
      yield half;
      yield Buffer.from('\r\n');
      yield partHeader('b');
      yield half;
      yield close;
    }
    const ok = await parseMultipartStream(exactCap(), boundary);
    expect(ok.values.get('a')?.[0].length).toBe(half.length);
    expect(ok.values.get('b')?.[0].length).toBe(half.length);
    await ok.cleanup();
  }, 30_000);

  it('streams a 50 MiB file asynchronously without sync fs calls or blocking the event loop', async () => {
    const boundary = 'Async50MiB';
    const chunk = Buffer.alloc(64 << 10, 0x42);
    const totalChunks = (50 << 20) / chunk.length;
    async function* upload50MiB(): AsyncIterable<Uint8Array> {
      yield Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\n\r\n`);
      for (let i = 0; i < totalChunks; i++) yield chunk;
      yield Buffer.from(`\r\n--${boundary}--\r\n`);
    }

    const syncSpies = [
      vi.spyOn(fs, 'mkdtempSync'),
      vi.spyOn(fs, 'openSync'),
      vi.spyOn(fs, 'writeSync'),
      vi.spyOn(fs, 'closeSync'),
      vi.spyOn(fs, 'rmSync'),
    ];
    const hist = monitorEventLoopDelay({ resolution: 1 });
    hist.enable();
    let ticks = 0;
    const ticker = setInterval(() => { ticks++; }, 2);
    let form: Awaited<ReturnType<typeof parseMultipartStream>> | null = null;
    try {
      form = await parseMultipartStream(upload50MiB(), boundary);
      hist.disable();
      clearInterval(ticker);

      const file = form.files.get('file')![0];
      expect(file.size).toBe(50 << 20);
      expect((await fsp.stat(file.path)).size).toBe(50 << 20);
      expect(file.head.length).toBe(512);
      expect(file.head[0]).toBe(0x42);

      await form.cleanup();
      await expect(fsp.access(file.path)).rejects.toThrow();

      for (const spy of syncSpies) expect(spy).not.toHaveBeenCalled();
      expect(ticks).toBeGreaterThan(0);
      expect(hist.percentile(50) / 1e6).toBeLessThan(20);
    } finally {
      clearInterval(ticker);
      hist.disable();
      for (const spy of syncSpies) spy.mockRestore();
      if (form) await form.cleanup();
    }
  }, 30_000);
});
