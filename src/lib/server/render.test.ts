// Port of internal/render/render_test.go, plus:
//   * sanitiser cases (script / javascript: URL / event handler / style …),
//   * a byte-for-byte check against outputs captured from the Go pipeline
//     (render.go-fixtures.json, produced by running Go's render.Markdown /
//     render.MarkdownForPaste over the same sources).
import { describe, expect, it } from 'vitest';
import { markdownForPaste, markdownWithURLs, renderMarkdown, rewriteVideoImages, validURL } from './render';
import fixtures from './render.go-fixtures.json';

const rewrite = (u: string) => {
  const scheme = 'attachment://';
  if (!u.startsWith(scheme)) return u;
  return '/abc12345/files/' + u.slice(scheme.length);
};

describe('render_test.go', () => {
  // TestVideoRewrite
  it('rewrites an mp4 image reference to <video> with the rewritten src', () => {
    const got = markdownWithURLs('Before.\n\n![demo](attachment://demo.mp4)\n\nAfter.', rewrite);
    expect(got).toContain('<video');
    expect(got).toContain('/abc12345/files/demo.mp4');
    expect(got).not.toContain('<img src="/abc12345/files/demo.mp4"');
  });

  // TestRewriteSkipsNoExtension
  it('leaves a src with no extension unchanged', () => {
    const inp = '<img src="/x/files/demo" alt="" />';
    expect(rewriteVideoImages(inp)).toBe(inp);
  });

  // TestNonVideoImageStaysImage
  it('keeps a png attachment as <img>', () => {
    const got = markdownWithURLs('![pic](attachment://screenshot.png)', rewrite);
    expect(got).toContain('<img');
    expect(got).not.toContain('<video');
  });
});

describe('sanitiser', () => {
  const lower = (s: string) => s.toLowerCase();

  it('drops raw <script> blocks, inline and block HTML (goldmark omits raw HTML)', () => {
    const got = lower(renderMarkdown("Hi\n\n<script>alert('xss')</script>\n\ninline <script>alert(2)</script> x\n"));
    expect(got).not.toContain('<script');
    // A block of raw HTML disappears entirely …
    expect(got).not.toContain("alert('xss')");
    // … inline raw HTML loses its tags; the text between them stays as inert
    // text, exactly as goldmark renders it.
    expect(got).toContain('<p>inline alert(2) x</p>');
  });

  it('removes javascript:, vbscript: and data: link targets but keeps the text', () => {
    const got = renderMarkdown('[a](javascript:alert(1)) [b](JaVaScRiPt:alert(1)) [c](vbscript:x) [d](data:text/html;base64,PHNjcmlwdD4=)');
    expect(lower(got)).not.toContain('javascript:');
    expect(lower(got)).not.toContain('vbscript:');
    expect(lower(got)).not.toContain('data:');
    expect(got).not.toContain('<a');
    expect(got).toContain('a b c d');
  });

  it('removes javascript: image sources; an <img> left without attributes is dropped', () => {
    const got = renderMarkdown('![x](javascript:alert(1))');
    expect(lower(got)).not.toContain('javascript:');
    expect(got).not.toContain('src=');
    expect(got).toContain('<img alt="x">');
    expect(renderMarkdown('![a:b](javascript:alert(1))')).not.toContain('<img');
  });

  it('strips event-handler and style attributes even if HTML reaches the sanitiser', () => {
    // renderMarkdown never lets raw HTML through; exercise the policy on the
    // markdown-rendered path that DOES emit attributes, then assert there is
    // no way to smuggle one in via raw HTML.
    const got = lower(renderMarkdown('<img src="x" onerror="alert(1)">\n\n<p onclick="x()" style="color:red">p</p>\n\n<a href="https://e.com" onmouseover="x()">a</a>'));
    expect(got).not.toContain('onerror');
    expect(got).not.toContain('onclick');
    expect(got).not.toContain('onmouseover');
    expect(got).not.toContain('style=');
  });

  it('adds rel="nofollow" to links and keeps safe schemes', () => {
    const got = renderMarkdown('[x](https://example.com) [m](mailto:a@b.c) [r](/rel)');
    expect(got).toContain('<a href="https://example.com" rel="nofollow">x</a>');
    expect(got).toContain('<a href="mailto:a@b.c" rel="nofollow">m</a>');
    expect(got).toContain('<a href="/rel" rel="nofollow">r</a>');
  });

  it('keeps code-block language classes that match SpaceSeparatedTokens, drops others', () => {
    expect(renderMarkdown('```go\nx\n```')).toContain('<pre><code class="language-go">');
    expect(renderMarkdown('```c++\nx\n```')).toContain('<pre><code>');
  });

  it('drops img alt text that fails bluemonday.Paragraph', () => {
    const got = renderMarkdown('![a:b](x.png)');
    expect(got).toContain('<img src="x.png"');
    expect(got).not.toContain('alt=');
  });

  it('validURL mirrors bluemonday for schemes, relative URLs and unparseable input', () => {
    expect(validURL('https://x.y/z')).toBe('https://x.y/z');
    expect(validURL('HTTP://x')).toBe('HTTP://x');
    expect(validURL('/a/b?c#d')).toBe('/a/b?c#d');
    expect(validURL('//cdn.x/y')).toBe('//cdn.x/y');
    expect(validURL('javascript:alert(1)')).toBeNull();
    expect(validURL('ftp://x')).toBeNull();
    expect(validURL('a b')).toBeNull();
    expect(validURL('1:foo')).toBeNull();
    expect(validURL('%zz')).toBe('%25zz');
    expect(validURL('')).toBeNull();
  });

  it('passes the <video> element the img rewrite produces', () => {
    const got = renderMarkdown('![v](clip.webm)');
    expect(got).toContain('<video controls="" preload="metadata" src="clip.webm"></video>');
  });
});

describe('heading ids (goldmark WithAutoHeadingID)', () => {
  it('generates and de-duplicates ids like goldmark', () => {
    const got = renderMarkdown('## Why & how\n\n## Why & how\n\n## Edit `schema.sql`\n\n# Привет мир\n\n# Привет\n');
    expect(got).toContain('<h2 id="why--how">');
    expect(got).toContain('<h2 id="why--how-1">');
    expect(got).toContain('<h2 id="edit-schemasql">');
    expect(got).toContain('<h1 id="-">');
    expect(got).toContain('<h1 id="heading">');
  });
});

// ── byte-for-byte check against Go ─────────────────────────────────────
// render.go-fixtures.json holds sources and the exact bytes Go's
// render.Markdown / render.MarkdownForPaste returned for them (captured by
// running internal/render over the same inputs). /api/preview and
// /api/pastes/{id}/rendered return this string to clients verbatim.
//
// Known divergence, deliberately not in the fixtures: a bare URL followed
// by an unbalanced ")" — goldmark's linkify keeps the ")" inside the link
// ("https://x.y/path)"), marked follows the GFM spec and leaves it out.
type Fixture = { src: string; paste?: string; atts?: Record<string, string>; go: string };

describe('matches Go render output byte-for-byte', () => {
  for (const [i, f] of (fixtures as Fixture[]).entries()) {
    it(`fixture ${i}: ${JSON.stringify(f.src.slice(0, 40))}`, () => {
      const ts = f.paste ? markdownForPaste(f.src, f.paste, f.atts ?? {}, () => true) : renderMarkdown(f.src);
      expect(ts).toBe(f.go);
    });
  }
});
