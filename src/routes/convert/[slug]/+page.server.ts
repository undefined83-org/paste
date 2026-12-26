// /convert/{slug}: a category page (image, audio, video) or a pair page (png-to-webp…), paste#42.
// A slug the server's formats don't name is a 404; a silent conversion service a 503.
import { error } from '@sveltejs/kit';
import { resolveSlug } from '#lib/convert/catalog.ts';
import { convertData } from '#lib/server/convert-pages.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
  const d = await convertData(event);
  if (!d.formats) error(503, 'the conversion service did not answer');
  const r = resolveSlug(d.formats, event.params.slug);
  if (!r) error(404, 'not found');
  return { ...d, route: r.kind === 'category' ? { screen: 'category' as const, cat: r.cat } : { screen: 'pair' as const, slug: r.pair.slug } };
};
