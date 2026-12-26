// Link-preview metadata for a paste page (paste#22). Chat apps fetch the page
// without JavaScript and read <title> and the Open Graph tags, so these are
// rendered server-side. A password-protected paste says only that it is
// protected: no file name, text or image leaves through a preview.
import type { Attachment, Paste } from '#lib/server/storage/index.ts';
import { humanBytes } from '#lib/format.ts';

export interface PageMeta {
  /** Without the " · paste" suffix, which Base adds. */
  title: string;
  description: string;
  /** Absolute URL, or '' for none. */
  image: string;
  url: string;
}

const DESCRIPTION_MAX = 200;
export const PROTECTED_TITLE = 'Protected paste';
export const ENCRYPTED_TITLE = 'Encrypted paste';

/** The first ATX heading's text, if the Markdown has one near the top. */
export function firstHeading(markdown: string): string {
  for (const line of markdown.split('\n').slice(0, 40)) {
    const m = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) return plain(m[1]);
  }
  return '';
}

/** Markdown inline syntax reduced to its words. */
function plain(s: string): string {
  return s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]+/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The first one or two lines of prose, skipping the heading used as the title. */
export function leadText(body: string, skipHeading: string): string {
  const out: string[] = [];
  let inFence = false;
  for (const raw of body.split('\n').slice(0, 200)) {
    if (/^\s*(```|~~~)/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    // Code, tables and headings are not prose; the title already has a heading.
    // A line that is wholly bold ("**1. Front**") is a heading in all but name.
    if (inFence || /^\s*\|/.test(raw) || /^\s{0,3}#{1,6}\s/.test(raw) || /^\s*(\*\*|__)[^*_]+(\*\*|__)\s*$/.test(raw)) continue;
    const line = plain(raw.replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+)/, ''));
    if (line === '' || /^[-=*_|:\s]+$/.test(line)) continue;
    if (skipHeading && line === skipHeading && out.length === 0) continue;
    out.push(line);
    if (out.length === 2) break;
  }
  const text = out.join(' ');
  return text.length > DESCRIPTION_MAX ? text.slice(0, DESCRIPTION_MAX - 1).trimEnd() + '…' : text;
}

/** "12 images · 1 video · 3 files". */
export function attachmentSummary(atts: Pick<Attachment, 'contentType'>[]): string {
  const n = { image: 0, video: 0, file: 0 };
  for (const a of atts) n[a.contentType.startsWith('image/') ? 'image' : a.contentType.startsWith('video/') ? 'video' : 'file']++;
  const part = (k: number, one: string, many: string) => (k ? `${k} ${k === 1 ? one : many}` : '');
  return [part(n.image, 'image', 'images'), part(n.video, 'video', 'videos'), part(n.file, 'file', 'files')].filter(Boolean).join(' · ');
}

export function pasteMeta(
  p: Pick<Paste, 'id' | 'kind' | 'filename' | 'contentType' | 'size' | 'encrypted'>,
  opts: {
    publicUrl: string;
    protected: boolean;
    markdown: boolean;
    body: string;
    attachments: Pick<Attachment, 'name' | 'contentType'>[];
  },
): PageMeta {
  const url = `${opts.publicUrl}/${p.id}`;
  if (opts.protected) return { title: PROTECTED_TITLE, description: '', image: '', url };
  if (p.encrypted) return { title: ENCRYPTED_TITLE, description: '', image: '', url };

  const heading = p.kind === 'text' && opts.markdown ? firstHeading(opts.body) : '';
  const title = heading || p.filename || p.id;

  const parts: string[] = [];
  if (p.kind === 'text') {
    const lead = leadText(opts.body, heading);
    if (lead) parts.push(lead);
  } else {
    parts.push(`${p.kind === 'image' ? 'Image' : p.kind === 'video' ? 'Video' : 'File'} · ${humanBytes(p.size)}`);
  }
  const summary = attachmentSummary(opts.attachments);
  if (summary) parts.push(summary);

  const firstImage = opts.attachments.find((a) => a.contentType.startsWith('image/'));
  const image =
    p.kind === 'image'
      ? `${url}/raw`
      : firstImage
        ? `${url}/files/${encodeURIComponent(firstImage.name)}`
        : '';
  return { title, description: parts.join(' · '), image, url };
}
