// tools/call implementations (Go: internal/mcp/tools.go). Tool failures are
// successful RPC results with isError=true so the client surfaces the
// message to the model; only malformed params fail the RPC (-32000).
import { fallbackMessage, storageFailure, withToolContext } from './errors';
import { mediaResp, type MediaResp } from '../media';
import { hasScope } from '#lib/server/auth/identity.ts';
import type { Identity } from '#lib/server/auth/identity.ts';
import { detectContentType, goExt, typeByExtension } from '#lib/server/api/mime.ts';
import { parseMaxViews } from '#lib/server/api/api.ts';
import {
  ExpiredError,
  NotFoundError,
  canAccess,
  viewsRemaining,
  type Paste,
  type PasteKind,
  type Visibility,
} from '#lib/server/storage/index.ts';
import { decodeBase64 } from './base64';
import { goQuote, unmarshalStruct, type Decoded, type StructSpec } from './gojson';
import type { McpServer } from './server';
import { toolAddAttachment, toolDeleteAttachment, toolListAttachments } from './attachments';
import { toolConvert, toolConvertCancel, toolConvertStatus } from './convert';
import { GET_ARGS, toolGetPaste, toolListPastes, toolUpdatePaste } from './manage';
import { liveStatus } from '#lib/server/live.ts';
import { gateMessage, isProtected, passwordGate, preparePassword, type PreparedPassword } from '#lib/server/password.ts';
import type { GuessLimits } from '#lib/server/storage/guess-limits.ts';
import { maybeRedactUpload } from '#lib/server/secret-redaction.ts';

export type ToolResult = Record<string, unknown>;
export type CallOutcome = { result: ToolResult } | { rpcError: string };

const CALL_PARAMS: StructSpec = {
  name: '',
  typeString: 'struct { Name string "json:\\"name\\""; Arguments json.RawMessage "json:\\"arguments\\"" }',
  fields: { name: 'string', arguments: 'raw' },
};

/** errorResult: a tool error as a successful tools/call result. */
export function errorResult(msg: string): ToolResult {
  return { content: [{ type: 'text', text: msg.trim() ? msg : fallbackMessage() }], isError: true };
}

export function okText(s: string): ToolResult {
  return { content: [{ type: 'text', text: s }] };
}

/** Go formats times with "2006-01-02T15:04:05Z" (UTC, seconds truncated). */
export function formatTime(d: Date): string {
  return d.toISOString().slice(0, 19) + 'Z';
}

export const str = (v: Decoded[string]): string => (v === undefined ? '' : (v as Buffer).toString('utf8'));
export const bytes = (v: Decoded[string]): Buffer => (v === undefined ? Buffer.alloc(0) : (v as Buffer));

/** json.Unmarshal(raw, &args) for a tool; raw comes from a validated body. */
export function decodeArgs(raw: Buffer | undefined, spec: StructSpec): { a: Decoded } | { err: ToolResult } {
  const { value, error } = unmarshalStruct(raw, spec, true);
  if (error !== null) return { err: errorResult('invalid arguments: ' + error) };
  return { a: value };
}

/** Message of anything a Go `err.Error()` would have produced. */
export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Who a wrong-password guess is counted against (password.ts clientKey);
 * the route passes it in, tests may leave the default.
 */
export interface CallContext {
  client: string;
  requestId?: string;
}

export async function callTool(s: McpServer, identity: Identity, raw: Buffer | undefined, cc: CallContext = { client: 'mcp' }): Promise<CallOutcome> {
  return withToolContext(cc.requestId, async () => {
    try { return await dispatchTool(s, identity, raw, cc); }
    catch (e) { return { result: errorResult(storageFailure(e).message) }; }
  });
}

async function dispatchTool(s: McpServer, identity: Identity, raw: Buffer | undefined, cc: CallContext): Promise<CallOutcome> {
  const { value: req, error } = unmarshalStruct(raw, CALL_PARAMS, true);
  if (error !== null) return { rpcError: 'invalid params: ' + error };
  const name = str(req.name);
  const args = req.arguments as Buffer | undefined;
  const objectWrites = ['delete_paste', 'update_paste', 'add_attachment', 'delete_attachment', 'convert'];
  const uploads = ['upload_text', 'upload_image', 'upload_video', 'upload_file'];
  const reads = ['get_paste', 'list_pastes', 'list_attachments'];
  // Conversion jobs (paste#37): `convert` is an object write above; cancelling writes, status reads.
  const jobWrites = ['convert_cancel'];
  const jobReads = ['convert_status'];
  if ((jobWrites.includes(name) || jobReads.includes(name)) && !hasScope(identity, jobWrites.includes(name) ? 'write' : 'read')) {
    return { result: errorResult('forbidden: ' + (jobWrites.includes(name) ? 'write' : 'read') + ' scope required') };
  }
  const write = uploads.includes(name) || objectWrites.includes(name);
  if ((write || reads.includes(name)) && !hasScope(identity, write ? 'write' : 'read')) {
    if (objectWrites.includes(name) || name === 'get_paste' || name === 'list_attachments') {
      const decoded = decodeArgs(args, { name: 'scopeArgs', typeString: 'mcp.scopeArgs', fields: { id: 'string', paste_id: 'string' } });
      if ('err' in decoded) return { result: decoded.err };
      const pid = name.endsWith('attachment') || name === 'list_attachments' ? str(decoded.a.paste_id) : str(decoded.a.id);
      if (pid) {
        let p: Paste;
        try { p = s.store.getPaste(pid); }
        catch (e) {
          if (e instanceof ExpiredError) p = e.paste;
          else return { result: errorResult(e instanceof NotFoundError ? 'paste not found' : storageFailure(e).message) };
        }
        if (!canAccess(p, identity.userId) || (!write && p.visibility === 'private')) return { result: errorResult('paste not found') };
      }
    }
    return { result: errorResult('forbidden: ' + (write ? 'write' : 'read') + ' scope required') };
  }
  let result: ToolResult;
  switch (name) {
    case 'upload_text': result = await toolUploadText(s, identity, args); break;
    case 'upload_image': result = await toolUploadBinary(s, identity, args, 'image'); break;
    case 'upload_video': result = await toolUploadBinary(s, identity, args, 'video'); break;
    case 'upload_file': result = await toolUploadBinary(s, identity, args, 'file'); break;
    case 'get_paste': result = await toolGetPaste(s, identity, args, cc); break;
    case 'list_pastes': result = await toolListPastes(s, identity, args); break;
    case 'delete_paste': result = await toolDeletePaste(s, identity, args); break;
    case 'update_paste': result = await toolUpdatePaste(s, identity, args); break;
    case 'add_attachment': result = await toolAddAttachment(s, identity, args); break;
    case 'list_attachments': result = await toolListAttachments(s, identity, args, cc); break;
    case 'delete_attachment': result = await toolDeleteAttachment(s, identity, args); break;
    case 'convert': result = await toolConvert(s, identity, args); break;
    case 'convert_status': result = toolConvertStatus(s, identity, args); break;
    case 'convert_cancel': result = toolConvertCancel(s, identity, args); break;
    default: result = errorResult('unknown tool: ' + name);
  }
  return { result };
}

// Go strings.TrimSpace (unicode.IsSpace) and strings.ToLower for the
// handful of characters where JS disagrees.
// Built from code points so no exotic whitespace appears in the source.
const GO_SPACE_CLASS = '[' + [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, [0x2000, 0x200a], 0x2028, 0x2029, 0x202f, 0x205f, 0x3000]
  .map((c) => (Array.isArray(c) ? hexEsc(c[0]) + '-' + hexEsc(c[1]) : hexEsc(c)))
  .join('') + ']';
function hexEsc(c: number): string {
  return '\\u' + c.toString(16).padStart(4, '0');
}
const GO_SPACE = new RegExp('^' + GO_SPACE_CLASS + '+|' + GO_SPACE_CLASS + '+$', 'g');
export function goTrimLower(s: string): string {
  return s.replace(GO_SPACE, '').replace(/\u0130/g, 'i').toLowerCase();
}

// ---- password protection (paste#13) ----

export type ToolPassword = PreparedPassword;

/** upload_* `password` / `generate_password` → what gets stored. Throws a safe Error. */
function toolPassword(a: Decoded): Promise<PreparedPassword> {
  return preparePassword(str(a.password), a.generate_password === true);
}

/**
 * The password gate for a read tool (get_paste, list_attachments): owner
 * and admins pass, anyone else needs the `password` argument. Returns the
 * error result to send, or null to go on. Call after canAccess.
 */
export async function toolGate(
  p: Paste,
  identity: Identity,
  offered: string,
  cc: CallContext,
  limits?: GuessLimits,
): Promise<ToolResult | null> {
  // No unlock cookie on MCP (no request passed): owner/admin or the argument.
  const g = await passwordGate(p, { identity, secret: Buffer.alloc(0), offered, client: cc.client, limits });
  if (g.ok) return null;
  if (g.status === 401 && g.reason === 'required') {
    return errorResult('password required: this paste is password protected; pass it in the "password" argument');
  }
  return errorResult(gateMessage(g));
}

/** parseToolVisibility mirrors api.parseVisibility. */
export function parseToolVisibility(s: string): Visibility {
  switch (goTrimLower(s)) {
    case '': return 'unlisted';
    case 'public': return 'public';
    case 'unlisted': return 'unlisted';
    case 'private': return 'private';
    default: throw new Error(`invalid visibility ${goQuote(s)} (want public|unlisted|private)`);
  }
}

// upload_text

const UPLOAD_TEXT_ARGS: StructSpec = {
  name: 'uploadTextArgs',
  typeString: 'mcp.uploadTextArgs',
  fields: {
    content: 'string', filename: 'string', language: 'string', visibility: 'string', slug: 'string', expires_in: 'string',
    password: 'string', generate_password: 'bool', live: 'bool', max_views: 'int',
  },
};

async function toolUploadText(s: McpServer, identity: Identity, raw: Buffer | undefined): Promise<ToolResult> {
  const d = decodeArgs(raw, UPLOAD_TEXT_ARGS);
  if ('err' in d) return d.err;
  const a = d.a;
  const content = bytes(a.content);
  if (content.length === 0) return errorResult('content is required');
  let vis: Visibility;
  let maxViews: number | null;
  try {
    vis = parseToolVisibility(str(a.visibility));
    maxViews = parseMaxViews(a.max_views as number | undefined);
  } catch (e) {
    return errorResult(errMsg(e));
  }
  const filename = str(a.filename);
  let ct = 'text/plain; charset=utf-8';
  if (filename !== '') {
    const c = typeByExtension(goExt(filename));
    if (c !== '') ct = c;
  }
  const { buffer: body, redactionsCount } = maybeRedactUpload(s.secretRedactionEnabled, content, 'text', ct, filename);
  try {
    const pw = await toolPassword(a);
    const p = await s.persist({
      body, kind: 'text', filename, contentType: ct, language: str(a.language),
      visibility: vis, slug: str(a.slug), expiresIn: str(a.expires_in), owner: identity,
      password: pw, live: a.live === true, maxViews,
    });
    return uploadResultPayload(s, p, pw, redactionsCount);
  } catch (e) {
    return errorResult(errMsg(e));
  }
}

// upload_image / upload_video / upload_file

const UPLOAD_BINARY_ARGS: StructSpec = {
  name: 'uploadBinaryArgs',
  typeString: 'mcp.uploadBinaryArgs',
  fields: {
    content: 'string', filename: 'string', content_type: 'string', visibility: 'string', slug: 'string', expires_in: 'string',
    password: 'string', generate_password: 'bool', live: 'bool', max_views: 'int',
  },
};

async function toolUploadBinary(s: McpServer, identity: Identity, raw: Buffer | undefined, kind: PasteKind): Promise<ToolResult> {
  const d = decodeArgs(raw, UPLOAD_BINARY_ARGS);
  if ('err' in d) return d.err;
  const a = d.a;
  const content = bytes(a.content);
  const filename = str(a.filename);
  if (content.length === 0) return errorResult('content is required (base64)');
  if (kind === 'file' && filename === '') return errorResult('filename is required for upload_file');
  let vis: Visibility;
  let maxViews: number | null;
  try {
    vis = parseToolVisibility(str(a.visibility));
    maxViews = parseMaxViews(a.max_views as number | undefined);
  } catch (e) {
    return errorResult(errMsg(e));
  }
  let body: Buffer;
  try {
    body = decodeBase64(content);
  } catch (e) {
    return errorResult('decode content: ' + errMsg(e));
  }
  let ct = str(a.content_type);
  if (ct === '' && filename !== '') ct = typeByExtension(goExt(filename));
  if (ct === '') ct = await detectContentType(body);
  // Caller asked for an image/video but the bytes don't look like one:
  // don't reject, downgrade so the viewer offers a download instead of a
  // broken <img>/<video>.
  if (kind === 'image' && !ct.startsWith('image/')) kind = 'file';
  if (kind === 'video' && !ct.startsWith('video/')) kind = 'file';
  const redacted = maybeRedactUpload(s.secretRedactionEnabled, body, kind, ct, filename);
  body = redacted.buffer;
  const { redactionsCount } = redacted;
  try {
    const pw = await toolPassword(a);
    const p = await s.persist({
      body, kind, filename, contentType: ct, language: '',
      visibility: vis, slug: str(a.slug), expiresIn: str(a.expires_in), owner: identity,
      password: pw, live: a.live === true, maxViews,
    });
    return uploadResultPayload(s, p, pw, redactionsCount);
  } catch (e) {
    return errorResult(errMsg(e));
  }
}

// delete_paste

async function toolDeletePaste(s: McpServer, identity: Identity, raw: Buffer | undefined): Promise<ToolResult> {
  const d = decodeArgs(raw, GET_ARGS);
  if ('err' in d) return d.err;
  const id = str(d.a.id);
  if (id === '') return errorResult('id is required');
  let p: Paste;
  try {
    p = s.store.getPaste(id);
  } catch (e) {
    if (e instanceof ExpiredError) p = e.paste;
    else if (e instanceof NotFoundError) return errorResult('paste not found');
    else return errorResult(storageFailure(e).message);
  }
  if (!canAccess(p, identity.userId)) return errorResult('paste not found');
  // Go keeps ownerless pastes deletable by any caller.
  if (p.ownerId !== '' && p.ownerId !== identity.userId) return errorResult('forbidden: not your paste');
  try {
    await s.store.deletePaste(id);
  } catch (e) {
    return errorResult(storageFailure(e).message);
  }
  return okText('deleted ' + id);
}

/** Response shared by all upload_* tools and update_paste. */
export async function uploadResultPayload(
  s: McpServer,
  p: Paste,
  pw?: ToolPassword,
  redactionsCount = 0,
): Promise<ToolResult> {
  const meta = withMedia(s, p, await metaPayload(s, p));
  // An agent uploading a video many browsers cannot play is told so, in words (paste#9).
  const warn = (meta.media as MediaResp | undefined)?.may_not_play_everywhere;
  const note = warn ? `\nNote: ${warn} video may not play in every browser (some show a black picture with sound). H.264 plays everywhere.` : '';
  const redactNote = redactionsCount > 0 ? `\nNote: ${redactionsCount} secret value(s) were automatically redacted before storage.` : '';
  if (pw?.phrase) {
    meta.password = pw.phrase;
    return {
      content: [{ type: 'text', text: `${s.urlFor(p.id)}\nPassphrase (shown once, not stored): ${pw.phrase}\n${SEND_WITH_LINK}${note}${redactNote}` }],
      structuredContent: meta,
    };
  }
  // A typed password is not echoed back, but the uploader is still reminded (paste#36).
  const typed = pw && isProtected(p) ? `\nPassword protected. ${SEND_WITH_LINK}` : '';
  return {
    content: [{ type: 'text', text: `${s.urlFor(p.id)}${typed}${note}${redactNote}` }],
    structuredContent: meta,
  };
}

/** paste#36: a protected link sent without its password cannot be opened. */
const SEND_WITH_LINK = 'Send the password together with this link, in the same private message: without it the link cannot be opened.';

/** Adds a video's media facts (paste#9) to a single-paste payload. */
export function withMedia(s: McpServer, p: Paste, out: Record<string, unknown>): Record<string, unknown> {
  if (p.kind === 'video') {
    const m = mediaResp(s.store.getMedia(p.id, '', p.blobRef));
    if (m) out.media = m;
  }
  return out;
}

export async function metaPayload(s: McpServer, p: Paste): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {
    id: p.id,
    url: s.urlFor(p.id),
    live: !!p.live,
    live_status: await liveStatus(s.store, p),
    raw_url: s.urlFor(p.id) + '/raw',
    kind: p.kind,
    size: p.size,
    visibility: p.visibility,
    created_at: formatTime(p.createdAt),
    content_type: p.contentType,
  };
  if (p.filename !== '') out.filename = p.filename;
  if (p.language !== '') out.language = p.language;
  if (p.ownerName !== '') out.owner = p.ownerName;
  if (p.expiresAt) out.expires_at = formatTime(p.expiresAt);
  out.protected = isProtected(p);
  if (p.maxViews != null) {
    out.max_views = p.maxViews;
    out.views_remaining = viewsRemaining(p) ?? 0;
  }
  if (p.encrypted) out.encrypted = true;
  return out;
}
