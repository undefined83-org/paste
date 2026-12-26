// Every HTTP operation with a contract (paste#61). scripts/openapi.mjs builds
// openapi.json from this table, and the test rig (test/helpers.ts) checks
// each response a test receives from a listed operation against it.
// Imports only zod and schema files.
import type { z } from 'zod';
import * as s from './paste-schema';
import * as c from './convert-schema';
import * as a from './account-schema';
import * as v from './service-schema';
import { signInOperations } from './sign-in-operations';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface Operation {
  id: string;
  method: Method;
  /** OpenAPI path template: /api/pastes/{id}. */
  path: string;
  summary: string;
  /** True when kept only for backwards compatibility. */
  deprecated?: boolean;
  query?: z.ZodObject;
  /** Request headers the operation reads. */
  headers?: { name: string; description: string }[];
  body?: {
    json?: z.core.$ZodType;
    multipart?: z.core.$ZodType;
    /** application/x-www-form-urlencoded. */
    form?: z.core.$ZodType;
    text?: string;
    /** An empty body is allowed. */
    optional?: boolean;
  };
  /**
   * Success statuses and their body: a zod schema for JSON, null for an empty
   * body, Content for another media type, Redirect for a 3xx with Location.
   * Errors are {"error": "..."}, or plain text when textErrors is set.
   */
  responses: Record<number, ResponseSpec>;
  /** Error bodies may also be plain text (routes outside /api). */
  textErrors?: boolean;
}

/** A non-JSON body. media "*\/*" is any type (stored file bytes). */
export interface Content {
  media: string;
  description: string;
}

/** A redirect; the Location header is required. */
export interface Redirect {
  redirect: string;
}

export type ResponseSpec = z.core.$ZodType | null | Content | Redirect;

export function isContent(r: ResponseSpec): r is Content {
  return r !== null && 'media' in r && !('_zod' in r);
}

export function isRedirect(r: ResponseSpec): r is Redirect {
  return r !== null && 'redirect' in r && !('_zod' in r);
}

const anyBytes: Content = { media: '*/*', description: "The stored bytes, with the file's own Content-Type." };
const blobHeaders = [
  { name: 'Range', description: 'One byte range, answered 206; an unsatisfiable range is 416.' },
  { name: 'If-Range', description: 'Serve the range only while this ETag still matches.' },
  { name: 'If-None-Match', description: 'An ETag; 304 when it still matches.' },
];
const plainOk: Content = { media: 'text/plain', description: 'ok' };

const pastePassword = { name: 'X-Paste-Password', description: 'Password of a protected paste.' };
const idempotencyKey = {
  name: 'Idempotency-Key',
  description:
    'Optional retry key (^[A-Za-z0-9_-]{1,128}$), retained 24 h. ' +
    'Replays 201/202 on retry, 409 while in flight or on token replay, 422 on body mismatch.',
};

export const operations: Operation[] = [
  {
    id: 'listPastes',
    method: 'GET',
    path: '/api/pastes',
    summary: "List the caller's pastes, or the public feed with scope=public.",
    query: s.listPastesQuery,
    responses: { 200: s.pasteList },
  },
  {
    id: 'createPaste',
    method: 'POST',
    path: '/api/pastes',
    summary: 'Create a paste from JSON, a multipart upload or a raw text body.',
    query: s.createPasteTextQuery,
    headers: [pastePassword, idempotencyKey],
    body: {
      json: s.createPasteJson,
      multipart: s.createPasteMultipart,
      text: 'The paste content. Options go in the query string.',
    },
    responses: { 201: s.paste },
  },
  {
    id: 'getPaste',
    method: 'GET',
    path: '/api/pastes/{id}',
    summary: "A paste's metadata.",
    headers: [pastePassword],
    responses: { 200: s.paste },
  },
  {
    id: 'updatePaste',
    method: 'PATCH',
    path: '/api/pastes/{id}',
    summary: "Change the caller's paste; absent fields stay as they are.",
    body: { json: s.updatePasteJson },
    responses: { 200: s.paste },
  },
  {
    id: 'deletePaste',
    method: 'DELETE',
    path: '/api/pastes/{id}',
    summary: "Delete the caller's paste.",
    responses: { 204: null },
  },
  {
    id: 'searchPastes',
    method: 'GET',
    path: '/api/search',
    summary: 'Deprecated. Owner-only filename and ID metadata filter (no body search).',
    deprecated: true,
    query: s.searchQuery,
    responses: { 200: s.searchResult },
  },
  {
    id: 'getMe',
    method: 'GET',
    path: '/api/me',
    summary: 'Who the caller is; authenticated is false for a visitor.',
    responses: { 200: s.me },
  },
  {
    id: 'updateMe',
    method: 'PATCH',
    path: '/api/me',
    summary: "Change the caller's display name.",
    body: { json: s.updateMeJson },
    responses: { 200: s.me },
  },
  {
    id: 'uploadPaste',
    method: 'POST',
    path: '/api/uploads',
    summary: 'Create a paste from a multipart upload.',
    headers: [pastePassword, idempotencyKey],
    body: { multipart: s.createPasteMultipart },
    responses: { 201: s.paste },
  },
  {
    id: 'getRendered',
    method: 'GET',
    path: '/api/pastes/{id}/rendered',
    summary: 'A Markdown paste rendered as HTML.',
    headers: [pastePassword],
    responses: { 200: s.rendered },
  },
  {
    id: 'listAttachments',
    method: 'GET',
    path: '/api/pastes/{id}/files',
    summary: "A paste's attached files.",
    headers: [pastePassword],
    responses: { 200: s.attachmentList },
  },
  {
    id: 'addAttachment',
    method: 'POST',
    path: '/api/pastes/{id}/files',
    summary: "Attach a file to the caller's paste.",
    headers: [idempotencyKey],
    body: { multipart: s.addAttachmentMultipart },
    responses: { 201: s.attachment },
  },
  {
    id: 'deleteAttachment',
    method: 'DELETE',
    path: '/api/pastes/{id}/files/{name}',
    summary: "Remove a file from the caller's paste.",
    responses: { 204: null },
  },
  {
    id: 'listConversions',
    method: 'GET',
    path: '/api/pastes/{id}/convert',
    summary: "The H.264 copies and conversion jobs of the caller's paste.",
    responses: { 200: c.conversions },
  },
  {
    id: 'requestConversion',
    method: 'POST',
    path: '/api/pastes/{id}/convert',
    summary: 'With "to": queue a job converting one file. Without: queue an H.264 copy of a video.',
    headers: [idempotencyKey],
    body: { json: c.convertJson, optional: true },
    responses: { 202: c.conversionRequested },
  },
  {
    id: 'getConvertFormats',
    method: 'GET',
    path: '/api/convert/formats',
    summary: 'What this server converts, with limits and encoder settings.',
    responses: { 200: c.formats },
  },
  {
    id: 'getConvertJob',
    method: 'GET',
    path: '/api/convert/jobs/{jobId}',
    summary: "Where the caller's job stands.",
    responses: { 200: c.job },
  },
  {
    id: 'cancelConvertJob',
    method: 'DELETE',
    path: '/api/convert/jobs/{jobId}',
    summary: "Cancel the caller's queued or running job; 409 when it already ended.",
    responses: { 200: c.job },
  },
  {
    id: 'getConvertQueue',
    method: 'GET',
    path: '/api/convert/queue',
    summary: "The shared conversion queue; others' private files are unnamed.",
    responses: { 200: c.queue },
  },
  {
    id: 'previewMarkdown',
    method: 'POST',
    path: '/api/preview',
    summary: 'Render Markdown as the view page would.',
    body: { json: a.previewJson },
    responses: { 200: a.previewResult },
  },
  {
    id: 'checkSlug',
    method: 'GET',
    path: '/api/slug/{slug}',
    summary: 'Whether a custom paste id is free: 200 free, 400 invalid (reason in X-Slug-Reason), 409 taken. HEAD works too.',
    responses: { 200: null },
  },
  {
    id: 'listTokens',
    method: 'GET',
    path: '/api/tokens',
    summary: "The caller's API tokens.",
    responses: { 200: a.tokenList },
  },
  {
    id: 'mintToken',
    method: 'POST',
    path: '/api/tokens',
    summary: 'Mint an API token for the caller; the secret is shown only in this answer.',
    headers: [idempotencyKey],
    body: { json: a.mintTokenJson, optional: true },
    responses: { 201: a.mintedToken },
  },
  {
    id: 'revokeToken',
    method: 'DELETE',
    path: '/api/tokens/{hash}',
    summary: "Revoke one of the caller's API tokens.",
    responses: { 204: null },
  },
  {
    id: 'provisionAgent',
    method: 'POST',
    path: '/api/provision/agents',
    summary: 'Create an agent account this provisioner owns, or replace its token: 201 created, 200 replaced.',
    body: { json: a.provisionAgentJson },
    responses: { 200: a.provisionedAgent, 201: a.provisionedAgent },
  },
  {
    id: 'adminListUsers',
    method: 'GET',
    path: '/api/admin/users',
    summary: 'Every account (admin).',
    responses: { 200: a.userList },
  },
  {
    id: 'adminCreateUser',
    method: 'POST',
    path: '/api/admin/users',
    summary: 'Create a local account (admin): 201 created, 200 when it already exists.',
    body: { json: a.createUserJson },
    responses: { 200: a.user, 201: a.user },
  },
  {
    id: 'adminDeactivateUser',
    method: 'POST',
    path: '/api/admin/users/{user_id}/deactivate',
    summary: 'Deactivate an account (admin).',
    responses: { 200: a.user },
  },
  {
    id: 'adminReactivateUser',
    method: 'POST',
    path: '/api/admin/users/{user_id}/reactivate',
    summary: 'Reactivate an account (admin).',
    responses: { 200: a.user },
  },
  {
    id: 'adminListTokens',
    method: 'GET',
    path: '/api/admin/users/{user_id}/tokens',
    summary: "An account's API tokens (admin).",
    responses: { 200: a.tokenList },
  },
  {
    id: 'adminMintToken',
    method: 'POST',
    path: '/api/admin/users/{user_id}/tokens',
    summary: 'Mint an API token for an account (admin); the secret is shown only in this answer.',
    headers: [idempotencyKey],
    body: { json: a.mintTokenJson, optional: true },
    responses: { 201: a.mintedToken },
  },
  {
    id: 'adminRevokeToken',
    method: 'DELETE',
    path: '/api/admin/users/{user_id}/tokens/{hash}',
    summary: "Revoke an account's API token (admin).",
    responses: { 204: null },
  },
  {
    id: 'protectedResourceMetadata',
    method: 'GET',
    path: '/.well-known/oauth-protected-resource',
    summary: 'OAuth protected resource metadata (RFC 9728) for /mcp.',
    responses: { 200: v.protectedResource },
    textErrors: true,
  },
  {
    id: 'getPasteRaw',
    method: 'GET',
    path: '/{id}/raw',
    summary: "A paste's bytes, shown inline when the type is safe to show.",
    headers: [pastePassword, ...blobHeaders],
    responses: { 200: anyBytes, 206: anyBytes, 304: null },
    textErrors: true,
  },
  {
    id: 'downloadPaste',
    method: 'GET',
    path: '/{id}/dl',
    summary: "A paste's bytes as a download.",
    headers: [pastePassword, ...blobHeaders],
    responses: { 200: anyBytes, 206: anyBytes, 304: null },
    textErrors: true,
  },
  {
    id: 'getLivePage',
    method: 'GET',
    path: '/{id}/page',
    summary: 'A live paste as a full HTML page.',
    responses: { 200: { media: 'text/html', description: 'The page.' } },
    textErrors: true,
  },
  {
    id: 'getAttachmentFile',
    method: 'GET',
    path: '/{id}/files/{name}',
    summary: "An attachment's bytes, shown inline when the type is safe to show.",
    headers: [pastePassword, ...blobHeaders],
    responses: { 200: anyBytes, 206: anyBytes, 304: null },
    textErrors: true,
  },
  {
    id: 'getAttachmentRaw',
    method: 'GET',
    path: '/{id}/files/{name}/raw',
    summary: "An attachment's bytes, shown inline when the type is safe to show.",
    headers: [pastePassword, ...blobHeaders],
    responses: { 200: anyBytes, 206: anyBytes, 304: null },
    textErrors: true,
  },
  {
    id: 'downloadAttachment',
    method: 'GET',
    path: '/{id}/files/{name}/dl',
    summary: "An attachment's bytes as a download.",
    headers: [pastePassword, ...blobHeaders],
    responses: { 200: anyBytes, 206: anyBytes, 304: null },
    textErrors: true,
  },
  {
    id: 'legacyCreateToken',
    method: 'POST',
    path: '/account/tokens',
    summary: 'Old token form target; redirects to the account page action.',
    responses: { 307: { redirect: '/account?/createToken' } },
    textErrors: true,
  },
  ...signInOperations,
  {
    id: 'healthz',
    method: 'GET',
    path: '/healthz',
    summary: 'Liveness.',
    responses: { 200: plainOk },
    textErrors: true,
  },
  {
    id: 'authCounters',
    method: 'GET',
    path: '/healthz/auth',
    summary: 'Sign-in and session counts since the process started.',
    responses: { 200: v.authCounters },
    textErrors: true,
  },
  {
    id: 'readyz',
    method: 'GET',
    path: '/readyz',
    summary: 'Readiness: 503 while storage is unavailable.',
    responses: { 200: plainOk },
    textErrors: true,
  },
  {
    id: 'robotsTxt',
    method: 'GET',
    path: '/robots.txt',
    summary: 'Crawler rules.',
    responses: { 200: { media: 'text/plain', description: 'robots.txt directives.' } },
    textErrors: true,
  },
  {
    id: 'llmsTxt',
    method: 'GET',
    path: '/llms.txt',
    summary: 'Machine-readable service overview for AI agents.',
    responses: { 200: { media: 'text/plain', description: 'llms.txt summary.' } },
    textErrors: true,
  },
  {
    id: 'mcp',
    method: 'POST',
    path: '/mcp',
    summary: 'MCP over JSON-RPC 2.0. Protocol errors are answered 200 with an error member; only notifications get 202.',
    body: { json: v.rpcRequest },
    responses: { 200: v.rpcResponse, 202: null },
    textErrors: true,
  },
  {
    id: 'mcpStream',
    method: 'GET',
    path: '/mcp',
    summary: 'Not supported: always 405.',
    responses: {},
    textErrors: true,
  },
  {
    id: 'setLivePages',
    method: 'POST',
    path: '/moderate/live-pages',
    summary: 'Turn live pages on or off (moderator form).',
    body: { form: v.livePagesForm },
    responses: { 303: { redirect: '/moderate' } },
    textErrors: true,
  },
];

/** The operation serving a request, by method and concrete path. */
export function findOperation(method: string, pathname: string): Operation | undefined {
  return operations.find((o) => o.method === method && pathPattern(o.path).test(pathname));
}

function pathPattern(path: string): RegExp {
  const re = path.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{[^}]+\}/g, '[^/]+');
  return new RegExp(`^${re}$`);
}
