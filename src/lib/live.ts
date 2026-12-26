export const LIVE_CAP = 1 << 20;
/** A complete HTML document, rather than a fragment or an ordinary code sample. */
export function wholeDocument(source: string): boolean {
  return new TextEncoder().encode(source).length <= LIVE_CAP && /^\s*(?:<!doctype\s+html\s*>\s*)?<html(?:\s[^>]*)?>[\s\S]*<\/html>\s*$/i.test(source);
}

export type LivePart = { html: string } | { source: string; block: number };
