// Builds openapi.json from src/lib/api/operations.ts (paste#61). Never edit
// openapi.json by hand.
//   npm run openapi              write openapi.json
//   npm run openapi -- --check   fail when the committed openapi.json is stale
// Requests use z.toJSONSchema(..., { io: "input" }), responses { io: "output" }.
// Also prints how many SvelteKit handlers have an operation.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { operations, isContent, isRedirect } from '../src/lib/api/operations.ts';
import * as pasteSchemas from '../src/lib/api/paste-schema.ts';
import * as convertSchemas from '../src/lib/api/convert-schema.ts';
import * as accountSchemas from '../src/lib/api/account-schema.ts';
import * as serviceSchemas from '../src/lib/api/service-schema.ts';

const schemas = { ...pasteSchemas, ...convertSchemas, ...accountSchemas, ...serviceSchemas };

const root = fileURLToPath(new URL('..', import.meta.url));
const file = join(root, 'openapi.json');
const target = 'openapi-3.0';

// Named components: every exported schema keeps its export name.
const inputs = z.registry();
const outputs = z.registry();
const names = new Map(Object.entries(schemas).filter(([, v]) => v instanceof z.core.$ZodType).map(([k, v]) => [v, k]));
const ref = (id) => ({ $ref: `#/components/schemas/${id}` });
const named = (registry, schema, fallback) => {
  const existing = registry.get(schema)?.id;
  if (existing) return ref(existing);
  const id = names.get(schema) ?? fallback;
  registry.add(schema, { id });
  return ref(id);
};
const inline = (schema, io) => {
  const { $schema, ...rest } = z.toJSONSchema(schema, { io, target, unrepresentable: 'any' });
  return rest;
};
const render = (registry, io) =>
  z.toJSONSchema(registry, { io, target, unrepresentable: 'any', uri: (id) => `#/components/schemas/${id}` }).schemas;

named(outputs, schemas.apiError, 'apiError');
const errorResponse = { description: 'Error', content: { 'application/json': { schema: ref('apiError') } } };
const textErrorResponse = {
  description: 'Error',
  content: { 'application/json': { schema: ref('apiError') }, 'text/plain': { schema: { type: 'string' } } },
};

const paths = {};
for (const op of operations) {
  const parameters = [
    ...[...op.path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => ({ name, in: 'path', required: true, schema: { type: 'string' } })),
    ...Object.entries(op.query?.shape ?? {}).map(([name, s]) => ({
      name,
      in: 'query',
      required: !s.safeParse(undefined).success,
      schema: inline(s, 'input'),
    })),
    ...(op.headers ?? []).map((h) => ({ name: h.name, in: 'header', required: false, description: h.description, schema: { type: 'string' } })),
  ];
  const content = {};
  if (op.body?.json) content['application/json'] = { schema: named(inputs, op.body.json, `${op.id}Json`) };
  if (op.body?.multipart) content['multipart/form-data'] = { schema: named(inputs, op.body.multipart, `${op.id}Multipart`) };
  if (op.body?.form) content['application/x-www-form-urlencoded'] = { schema: named(inputs, op.body.form, `${op.id}Form`) };
  if (op.body?.text) content['text/plain'] = { schema: { type: 'string', description: op.body.text } };
  const responses = {};
  for (const [status, spec] of Object.entries(op.responses)) {
    if (spec === null) responses[status] = { description: 'No content' };
    else if (isRedirect(spec))
      responses[status] = {
        description: `Redirect to ${spec.redirect}`,
        headers: { Location: { required: true, schema: { type: 'string' } } },
      };
    else if (isContent(spec))
      responses[status] = {
        description: spec.description,
        content: { [spec.media]: { schema: { type: 'string', ...(spec.media.startsWith('text/') ? {} : { format: 'binary' }) } } },
      };
    else responses[status] = { description: 'OK', content: { 'application/json': { schema: named(outputs, spec, `${op.id}${status}`) } } };
  }
  responses.default = op.textErrors ? textErrorResponse : errorResponse;
  const operation = { operationId: op.id, summary: op.summary };
  if (op.deprecated) operation.deprecated = true;
  if (parameters.length) operation.parameters = parameters;
  if (op.body) operation.requestBody = { required: !op.body.text && !op.body.optional, content };
  operation.responses = responses;
  (paths[op.path] ??= {})[op.method.toLowerCase()] = operation;
}

const doc = {
  openapi: '3.0.3',
  info: { title: 'Paste API', version: '1' },
  servers: [{ url: 'https://paste.example' }],
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
    // Request and response forms of one schema differ, so each side is its own component.
    schemas: sortKeys(merge(render(inputs, 'input'), render(outputs, 'output'))),
  },
  security: [{ bearer: [] }, {}],
  paths: sortKeys(paths),
};

function merge(a, b) {
  const clash = Object.keys(a).filter((k) => Object.hasOwn(b, k));
  if (clash.length) throw new Error(`schemas used as both request and response: ${clash.join(', ')}`);
  return { ...a, ...b };
}
function sortKeys(obj) {
  return Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)));
}

const text = JSON.stringify(doc, null, 2) + '\n';

// Coverage: SvelteKit handlers with an operation, out of all handlers.
const handlers = [];
const walk = (dir) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name === '+server.ts') {
      const route = '/' + relative(join(root, 'src/routes'), dir).split('\\').join('/');
      for (const [, m] of readFileSync(p, 'utf8').matchAll(/export const (GET|POST|PUT|PATCH|DELETE)\b/g)) {
        handlers.push(`${m} ${route.replace(/\[(?:\.\.\.)?([^\]=]+)(?:=[^\]]+)?\]/g, '{$1}')}`);
      }
    }
  }
};
walk(join(root, 'src/routes'));
const covered = new Set(operations.map((o) => `${o.method} ${o.path}`));
const missing = operations.filter((o) => !handlers.includes(`${o.method} ${o.path}`));
if (missing.length) {
  console.error(`operations without a handler: ${missing.map((o) => o.id).join(', ')}`);
  process.exit(1);
}
console.log(`${handlers.filter((h) => covered.has(h)).length} of ${handlers.length} handlers have a schema`);

if (process.argv.includes('--check')) {
  let current = '';
  try {
    current = readFileSync(file, 'utf8');
  } catch {
    /* missing counts as stale */
  }
  if (current !== text) {
    console.error('openapi.json is stale: run npm run openapi and commit it');
    process.exit(1);
  }
  console.log('openapi.json is current');
} else {
  writeFileSync(file, text);
  console.log(`wrote ${relative(process.cwd(), file)}`);
}
