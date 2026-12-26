// Mock API for client tests (paste#61): every request is parsed with its
// operation's request schema before the mock answers, so a request the server
// would refuse fails the client's test instead of passing against a lenient
// mock. Imports only the operation table and zod, so client tests stay light.
import { z } from 'zod';
import { findOperation } from '../src/lib/api/operations';

/** Throws when the request does not match its operation in src/lib/api/operations.ts. */
export async function checkRequest(req: Request): Promise<void> {
  const url = new URL(req.url);
  const op = findOperation(req.method, url.pathname);
  if (!op) throw new Error(`mock: no operation for ${req.method} ${url.pathname}`);
  const where = `${op.id} (${req.method} ${url.pathname})`;
  const fail = (what: string, e: z.ZodError) => {
    throw new Error(`mock: ${where} ${what} does not match: ${e.message}`);
  };
  if (op.query) {
    const r = z.safeParse(op.query, Object.fromEntries(url.searchParams));
    if (!r.success) fail('query', r.error);
  }
  const text = await req.clone().text();
  if (text === '') {
    if (op.body && !op.body.optional && !op.body.text) throw new Error(`mock: ${where} needs a body`);
    return;
  }
  if (!op.body) throw new Error(`mock: ${where} takes no body`);
  const type = (req.headers.get('content-type') ?? '').toLowerCase();
  if (type.startsWith('application/json')) {
    if (!op.body.json) throw new Error(`mock: ${where} takes no JSON body`);
    const r = z.safeParse(op.body.json, JSON.parse(text));
    if (!r.success) fail('JSON body', r.error);
  } else if (type.startsWith('multipart/form-data')) {
    if (!op.body.multipart) throw new Error(`mock: ${where} takes no multipart body`);
    const form = await req.formData();
    // A file part is a string of bytes on the wire; its schema says format: binary.
    const fields = Object.fromEntries([...form.keys()].map((k) => [k, form.get(k) instanceof File ? '' : form.get(k)]));
    const r = z.safeParse(op.body.multipart, fields);
    if (!r.success) fail('multipart body', r.error);
  } else if (type.startsWith('application/x-www-form-urlencoded')) {
    if (!op.body.form) throw new Error(`mock: ${where} takes no form body`);
    const r = z.safeParse(op.body.form, Object.fromEntries(new URLSearchParams(text)));
    if (!r.success) fail('form body', r.error);
  } else if (!op.body.text) {
    throw new Error(`mock: ${where} does not take ${type || 'an untyped body'}`);
  }
}

/** A fetch that checks each request with checkRequest, then answers with `answer`. */
export function mockApi(answer: (req: Request) => Response | Promise<Response>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const base = input instanceof Request ? input : new Request(new URL(String(input), 'http://test.local'), init);
    await checkRequest(base.clone());
    return answer(base);
  }) as typeof fetch;
}
