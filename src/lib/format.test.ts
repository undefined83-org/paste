// Port of internal/web/toc_test.go plus the format.go helpers the pages rely on.
import { describe, expect, it } from 'vitest';
import {
  agentSlug, ago, countLines, lastUsedHuman, decodeBasicEntities, downloadExt, extractTOC, humanAge, humanBytes, humanExpires, initials,
  pluralize, publicHost, readingTime, searchSuggestions, shortHash, type TocItem,
} from './format';

describe('extractTOC (toc_test.go TestExtractTOC)', () => {
  const cases: { name: string; html: string; want: TocItem[] | null }[] = [
    {
      name: 'two headings yield two items',
      html: '<h1 id="top">Top</h1><p>Intro</p><h2 id="endpoints">Endpoints</h2><p>x</p><h2 id="diagram">Diagram</h2>',
      want: [{ id: 'endpoints', title: 'Endpoints' }, { id: 'diagram', title: 'Diagram' }],
    },
    {
      name: 'inline code in heading is stripped',
      html: '<h2 id="a">A</h2><h2 id="schema">Edit <code>schema.sql</code></h2>',
      want: [{ id: 'a', title: 'A' }, { id: 'schema', title: 'Edit schema.sql' }],
    },
    {
      name: 'entity decoding for amp/lt/gt/quot',
      html: '<h2 id="a">A</h2><h2 id="ops">Ops &amp; tools</h2><h2 id="cmp">3 &lt; 5</h2>',
      want: [{ id: 'a', title: 'A' }, { id: 'ops', title: 'Ops & tools' }, { id: 'cmp', title: '3 < 5' }],
    },
    { name: 'single heading returns nil — rail noise not worth it', html: '<h2 id="only">Only one</h2>', want: null },
    {
      name: 'heading without id is skipped',
      html: '<h2 id="kept">Kept</h2><h2>Skipped</h2><h2 id="also">Also kept</h2>',
      want: [{ id: 'kept', title: 'Kept' }, { id: 'also', title: 'Also kept' }],
    },
    {
      name: 'h1 and h3 ignored — only h2 surfaces in the rail',
      html: '<h1 id="t">T</h1><h2 id="a">A</h2><h3 id="b">B</h3><h2 id="c">C</h2>',
      want: [{ id: 'a', title: 'A' }, { id: 'c', title: 'C' }],
    },
    { name: 'empty input returns nil', html: '', want: null },
  ];
  for (const tc of cases) {
    it(tc.name, () => {
      const got = extractTOC(tc.html);
      expect(got?.length ?? 0).toBe(tc.want?.length ?? 0);
      expect(got).toEqual(tc.want);
    });
  }

  it("decodes Go's &#34; / &#39; serialisation too", () => {
    expect(decodeBasicEntities('say &#34;hi&#34; &amp; &#39;bye&#39;')).toBe(`say "hi" & 'bye'`);
    // strings.NewReplacer is a single pass: &amp;lt; → &lt;, not <.
    expect(decodeBasicEntities('&amp;lt;')).toBe('&lt;');
  });
});

describe('format.go helpers', () => {
  it('humanBytes matches Go %.1f (ties to even)', () => {
    expect(humanBytes(0)).toBe('0 B');
    expect(humanBytes(1023)).toBe('1023 B');
    expect(humanBytes(1024)).toBe('1.0 KiB');
    expect(humanBytes(1280)).toBe('1.2 KiB'); // 1.25 → Go rounds half to even
    expect(humanBytes(1536)).toBe('1.5 KiB');
    expect(humanBytes(1 << 20)).toBe('1.0 MiB');
    expect(humanBytes(5 * (1 << 30))).toBe('5.0 GiB');
  });

  it('humanAge / humanExpires', () => {
    expect(humanAge(59_000)).toBe('just now');
    expect(humanAge(5 * 60_000)).toBe('5m');
    expect(humanAge(3 * 3600_000 + 59 * 60_000)).toBe('3h');
    expect(humanAge(2 * 86400_000)).toBe('2d');
    expect(humanAge(65 * 86400_000)).toBe('2mo');
    const now = Date.now();
    expect(humanExpires(null, now)).toBe('never');
    expect(humanExpires(new Date(now - 1), now)).toBe('expired');
    expect(humanExpires(new Date(now + 2 * 3600_000 + 1000), now)).toBe('in 2h');
    expect(humanExpires(new Date(now + 30_000), now)).toBe('in under a minute'); // not "in just now"
  });

  it('ago: "just now" stands alone, never "just now ago"', () => {
    expect(ago(10_000)).toBe('just now');
    expect(ago(5 * 60_000)).toBe('5m ago');
    const now = Date.now();
    expect(lastUsedHuman(new Date(now - 10_000), now)).toBe('just now');
    expect(lastUsedHuman(new Date(now - 2 * 86400_000), now)).toBe('2d ago');
    expect(lastUsedHuman(null, now)).toBe('never used');
  });

  it('publicHost strips the scheme and keeps the port', () => {
    expect(publicHost('https://paste.example')).toBe('paste.example');
    expect(publicHost('http://localhost:5173')).toBe('localhost:5173');
    expect(publicHost('paste.example')).toBe('paste.example');
  });

  it('downloadExt, countLines, readingTime', () => {
    expect(downloadExt({ filename: 'a.tar.gz', language: 'go' })).toBe('.gz');
    expect(downloadExt({ filename: 'README', language: 'Markdown' })).toBe('.md');
    expect(downloadExt({ filename: '', language: 'go' })).toBe('.go');
    expect(downloadExt({ filename: '', language: '' })).toBe('');
    const enc = new TextEncoder();
    expect(countLines(enc.encode(''))).toBe(0);
    expect(countLines(enc.encode('a\nb'))).toBe(2);
    expect(countLines(enc.encode('a\nb\n'))).toBe(2);
    expect(readingTime(enc.encode('short'))).toBe('');
    expect(readingTime(enc.encode('word '.repeat(500)))).toBe('2 min read');
    expect(readingTime(enc.encode('word '.repeat(150)))).toBe('1 min read');
  });

  it('initials, shortHash', () => {
    expect(initials('alice')).toBe('AL');
    expect(initials('a-b')).toBe('AB');
    // Go only stops at two after a LETTER, so digits-then-letter yields three.
    expect(initials('42x')).toBe('42X');
    expect(initials('7zed')).toBe('7Z');
    expect(initials('--')).toBe('?');
    expect(shortHash('0123456789abcdef')).toBe('0123456789ab');
  });

  it('agentSlug and searchSuggestions follow web.go', () => {
    expect(agentSlug('Claude MCP', 'abcdef123456')).toBe('claude-mcp-abcdef');
    expect(agentSlug('  ', 'abcdef123456')).toBe('t-abcdef12');
    expect(agentSlug('--x--', 'ab')).toBe('x-ab');
    expect(searchSuggestions('"foo bar" baz foo')).toEqual(['foo', 'bar', 'baz']);
    expect(searchSuggestions('one')).toEqual([]);
  });

  it('pluralize picks English singular/plural via Intl.PluralRules', () => {
    expect(pluralize(0, 'minute', 'minutes')).toBe('minutes');
    expect(pluralize(1, 'minute', 'minutes')).toBe('minute');
    expect(pluralize(2, 'minute', 'minutes')).toBe('minutes');
    expect(pluralize(1, 'page', 'pages')).toBe('page');
    expect(pluralize(5, 'page', 'pages')).toBe('pages');
  });
});
