// Go: web.Handler.list — the caller's pastes (owner-scoped, 100 newest),
// with optional owner-only filename/ID metadata filter (?q=) and kind (?kind=).
import { error } from '@sveltejs/kit';
import { app } from '#lib/server/app.ts';
import type { PasteKind } from '#lib/server/storage/index.ts';
import { listEntry, webServerError } from '#lib/server/web.ts';
import type { PageServerLoad } from './$types';

const VALID_KINDS = new Set<PasteKind>(['text', 'image', 'video', 'file']);

export const load: PageServerLoad = ({ locals, url }) => {
  const a = app();
  // Defense-in-depth behind gate.ts: never pass an empty ownerId to listPastes
  // when OAuth is enabled, as an empty ownerId drops the owner filter.
  if (a.oauth !== null && locals.identity.userId === '') error(401, 'Sign in required.');
  const q = (url.searchParams.get('q') ?? '').trim();
  const rawKind = (url.searchParams.get('kind') ?? '').trim().toLowerCase();
  const kind: PasteKind | '' = VALID_KINDS.has(rawKind as PasteKind) ? (rawKind as PasteKind) : '';
  let pastes;
  try {
    pastes = a.store.listPastes({
      ownerId: locals.identity.userId,
      query: q || undefined,
      kind: kind || undefined,
      limit: 100,
    });
  } catch (e) {
    webServerError(locals, e);
  }
  return {
    heading: 'my pastes',
    pastes: pastes.map((p) => listEntry(p, false)),
    query: q,
    kind,
    hasFilter: q !== '' || kind !== '',
  };
};
