import { describe, expect, it } from 'vitest';
import { attachmentSummary, firstHeading, leadText, pasteMeta, PROTECTED_TITLE } from './meta';

const base = { id: 'abcd1234', kind: 'text' as const, filename: 'page.md', contentType: 'text/markdown', size: 100 };
const URL = 'https://paste.example.test';

describe('pasteMeta (paste#22)', () => {
  it('a Markdown paste is titled by its first heading and described by its first lines', () => {
    const m = pasteMeta(base, {
      publicUrl: URL, protected: false, markdown: true, attachments: [],
      body: '# Pistol pose now: which part looks wrong?\n\nCurrent game pose with the **pistol** aimed.\n\n### 1. Front\n\n![front](attachment://1-front.png)\n\nPlease tell me.\n',
    });
    expect(m).toEqual({
      title: 'Pistol pose now: which part looks wrong?',
      description: 'Current game pose with the pistol aimed. Please tell me.',
      image: '',
      url: `${URL}/abcd1234`,
    });
  });

  it('falls back to the file name, then the id', () => {
    expect(pasteMeta(base, { publicUrl: URL, protected: false, markdown: true, body: 'no heading', attachments: [] }).title).toBe('page.md');
    expect(pasteMeta({ ...base, filename: '' }, { publicUrl: URL, protected: false, markdown: false, body: 'x', attachments: [] }).title).toBe('abcd1234');
  });

  it('attachments: counted in the description, the first image is the preview image', () => {
    const m = pasteMeta(base, {
      publicUrl: URL, protected: false, markdown: true, body: '# Shots\n\nThree angles.',
      attachments: [
        { name: 'notes.txt', contentType: 'text/plain' },
        { name: '1 front.png', contentType: 'image/png' },
        { name: '2-back.png', contentType: 'image/png' },
        { name: 'walk.mp4', contentType: 'video/mp4' },
      ],
    });
    expect(m.description).toBe('Three angles. · 2 images · 1 video · 1 file');
    expect(m.image).toBe(`${URL}/abcd1234/files/1%20front.png`);
  });

  it('an image paste previews itself', () => {
    const m = pasteMeta({ ...base, kind: 'image', filename: 'shot.png', contentType: 'image/png', size: 2048 }, { publicUrl: URL, protected: false, markdown: false, body: '', attachments: [] });
    expect(m).toMatchObject({ title: 'shot.png', description: 'Image · 2.0 KiB', image: `${URL}/abcd1234/raw` });
  });

  it('a password-protected paste leaks no title, text or image', () => {
    const m = pasteMeta(base, {
      publicUrl: URL, protected: true, markdown: true, body: '# Launch codes\n\nThe answer is pineapple.',
      attachments: [{ name: 'secret.png', contentType: 'image/png' }],
    });
    expect(m).toEqual({ title: PROTECTED_TITLE, description: '', image: '', url: `${URL}/abcd1234` });
    expect(JSON.stringify(m)).not.toMatch(/Launch|pineapple|secret|page\.md/);
  });
});

describe('helpers', () => {
  it('firstHeading takes the first ATX heading only', () => {
    expect(firstHeading('intro\n## Second *bold* ##\n# First')).toBe('Second bold');
    expect(firstHeading('no heading here')).toBe('');
  });
  it('leadText leaves out images and their alt text: a picture is not prose', () => {
    expect(leadText('# T\n\nIntro line.\n\n![001](attachment://img-001.png)\n![compare](attachment://c.mp4)', 'T')).toBe('Intro line.');
    expect(leadText('![front](a.png) caption after', '')).toBe('caption after');
    expect(leadText('Lead.\n\n**1. Front**\n![front](a.png)\n\nNext.', '')).toBe('Lead. Next.');
  });
  it('leadText skips code fences, tables and the title heading, and caps the length', () => {
    expect(leadText('# T\n```\ncode\n```\n| a | b |\n|---|---|\nReal text.', 'T')).toBe('Real text.');
    expect(leadText('x'.repeat(500), '').length).toBe(200);
  });
  it('attachmentSummary pluralises', () => {
    expect(attachmentSummary([{ contentType: 'image/png' }])).toBe('1 image');
    expect(attachmentSummary([])).toBe('');
  });
});
