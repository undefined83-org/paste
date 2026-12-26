import { isMarkdown, type Paste, type Store } from './storage';
import { liveDocuments } from './render';
import { LIVE_CAP, wholeDocument } from '#lib/live.ts';

export type { LiveStatus } from '#lib/api/paste-schema.ts';
import type { LiveStatus } from '#lib/api/paste-schema.ts';
export async function liveStatus(store: Store, p: Paste): Promise<LiveStatus> {
  if (!store.livePagesEnabled()) return 'site_disabled';
  if (!p.live) return 'off';
  if (p.size > LIVE_CAP) return 'too_large';
  if (p.kind !== 'text') return 'not_html';
  try {
    const body = (await store.readPasteHead(p, LIVE_CAP + 1)).toString('utf8');
    return wholeDocument(body) || (isMarkdown(p) && liveDocuments(body).some(wholeDocument)) ? 'ready' : 'not_html';
  } catch { return 'unavailable'; }
}
