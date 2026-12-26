// Request-body fields as the Go-compatible JSON decoder reads them
// (src/lib/server/api/http.ts decodeGoJSON). Each helper is a zod schema
// for what a client may send, tagged with the Go field type the decoder
// uses, so a route's zod schema is also its decoder's field list and the
// two cannot drift. Imports only zod: clients and scripts can import it.
import { z } from 'zod';

export type GoFieldType = 'string' | 'bool' | '*bool' | '*string' | '*int' | '[]string';

const goTypes = new WeakMap<z.ZodType, GoFieldType>();

function tag<S extends z.ZodType>(schema: S, type: GoFieldType): S {
  goTypes.set(schema, type);
  return schema;
}

/** Go `string`: absent or null decodes to "". */
export const goString = () => tag(z.string().nullish().transform((v) => v ?? ''), 'string');
/** Go `bool`: absent or null decodes to false. */
export const goBool = () => tag(z.boolean().nullish().transform((v) => v ?? false), 'bool');
/** Go `*string`: absent or null means "not given". */
export const goOptString = () => tag(z.string().nullish().transform((v) => v ?? null), '*string');
/** Go `*bool`: absent or null means "not given". */
export const goOptBool = () => tag(z.boolean().nullish().transform((v) => v ?? null), '*bool');
/** Go `*int`: absent or null means "not given". */
export const goOptInt = () => tag(z.number().int().nullish().transform((v) => v ?? null), '*int');
/** Go `[]string`: absent or null means "not given". */
export const goStrings = () => tag(z.array(z.string()).nullish().transform((v) => v ?? null), '[]string');

/** The Go field type of a schema built with the helpers above. */
export function goFieldType(schema: z.ZodType): GoFieldType | undefined {
  return goTypes.get(schema);
}
