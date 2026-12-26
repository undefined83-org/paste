// Server side of the convert pages (paste#42): the formats and the server's line come from the
// conversion API (through SvelteKit's fetch, so the caller's session goes with them), the
// "From a paste" sheet from the store — only the caller's own pastes, never anyone else's.
import type { RequestEvent } from '@sveltejs/kit';
import { getFormats, getQueue, type Formats, type Queue } from '#lib/client/convert-api.ts';
import type { PickFile, PickPaste } from '#lib/convert/catalog.ts';
import { app } from './app';
import type { Identity } from './auth/identity';

export interface ConvertData {
  /** null = the conversion service did not answer; the pages say so. */
  formats: Formats | null;
  queue: Queue | null;
  pastes: PickPaste[];
}

const MAX_PASTES = 20;

/** The caller's recent pastes that hold a file (text bodies are not convertible). */
export function pickPastes(identity: Identity): PickPaste[] {
  if (!identity.userId) return [];
  const st = app().store;
  const out: PickPaste[] = [];
  for (const p of st.listPastes({ ownerId: identity.userId, limit: 60 })) {
    const files: PickFile[] = [];
    if (p.kind !== 'text') {
      const m = p.kind === 'video' ? st.getMedia(p.id, '', p.blobRef) : null;
      files.push({ name: '', label: p.filename || p.id, contentType: p.contentType, size: p.size, url: `/${p.id}/raw`, dl: `/${p.id}/dl`, media: m ? facts(m) : undefined });
    }
    for (const a of st.listAttachments(p.id)) {
      const m = a.contentType.startsWith('video/') ? st.getMedia(p.id, a.name, a.blobRef) : null;
      const base = `/${p.id}/files/${encodeURIComponent(a.name)}`;
      files.push({ name: a.name, label: a.name, contentType: a.contentType, size: a.size, url: base, dl: `${base}/dl`, media: m ? facts(m) : undefined });
    }
    if (!files.length) continue;
    out.push({ id: p.id, title: p.filename || p.id, visibility: p.visibility, files });
    if (out.length >= MAX_PASTES) break;
  }
  return out;
}

function facts(m: NonNullable<ReturnType<ReturnType<typeof app>['store']['getMedia']>>): PickFile['media'] {
  return { codec: m.videoCodec, bitDepth: m.bitDepth, w: m.width, h: m.height, dur: m.durationSec, audio: m.audioCodec ?? null };
}

export async function convertData(event: Pick<RequestEvent, 'fetch' | 'locals'>): Promise<ConvertData> {
  const [formatsRes, queueRes] = await Promise.allSettled([getFormats(event.fetch), getQueue(event.fetch)]);
  const formats = formatsRes.status === 'fulfilled' ? formatsRes.value : null;
  const queue = queueRes.status === 'fulfilled' ? queueRes.value : null;
  let pastes: PickPaste[] = [];
  try {
    pastes = pickPastes(event.locals.identity);
  } catch {
    /* the sheet stays empty; uploading still works */
  }
  return { formats, queue, pastes };
}
