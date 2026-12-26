// /convert: the hub (paste#42). Formats and the server's line come from the conversion API.
import { convertData } from '#lib/server/convert-pages.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => convertData(event);
