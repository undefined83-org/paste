// Minimal MCP (Model Context Protocol) server over the streamable-HTTP
// transport (Go: internal/mcp/mcp.go). Hand-written JSON-RPC 2.0: only
// initialize + tools are needed.
//
// Spec reference: https://modelcontextprotocol.io/specification/2025-06-18/server
//
// Auth is enforced centrally (hooks.server.ts gates GET/POST /mcp like Go's
// RequireAuthAPI group); the handler only reads the resolved identity.
// /.well-known/oauth-protected-resource is public (RFC 9728) so MCP clients
// can discover the GitLab issuer and run an OAuth 2.1 flow.
//
// Wire compatibility with the Go server is the whole point of this module:
// the JSON decoding/encoding goes through gojson.ts so error strings, key
// order, escaping and id echoing are byte-identical.
import { storageFailure } from './errors';
import type { Converter } from '#lib/server/convert.ts';
import type { Identity } from '#lib/server/auth/identity.ts';
import { goResponse, httpError } from '#lib/server/auth/http.ts';
import { createExpiry } from '#lib/server/api/expiry.ts';
import { newId, validateSlug, ID_LENGTH } from '#lib/server/id.ts';
import {
  ConflictError,
  normalizeVisibility,
  type Paste,
  type PasteKind,
  type Store,
  type Visibility,
} from '#lib/server/storage/index.ts';
import {
  checkValid,
  goMarshal,
  RawJSON,
  skipSpace,
  unmarshalStruct,
  unmarshalStructArray,
  type Decoded,
  type StructSpec,
} from './gojson';
import { callTool, type CallContext, type ToolPassword, type ToolResult } from './tools';
import { toolDescriptors } from './descriptors';

export const PROTOCOL_VERSION = '2025-06-18';
export const SERVER_NAME = 'paste';
export const SERVER_VERSION = '0.1.0';
const INSTRUCTIONS = 'Upload text/images/files to a self-hosted paste service. Returned URLs are shareable.';

export interface McpServerOptions {
  store: Store;
  publicUrl: string;
  maxBody: number;
  /**
   * OAuth authorization server surfaced by the protected-resource metadata.
   * Optional; when empty authorization_servers is omitted.
   */
  issuer: string;
  /** The conversion engine for the convert tools (paste#37); absent = they answer an error. */
  converter?: Converter;
  /** Pre-upload secret redaction flag (PASTE_SECRET_REDACTION_ENABLED, paste#76). Default false. */
  secretRedactionEnabled?: boolean;
}

const RPC_REQUEST: StructSpec = {
  name: 'rpcRequest',
  typeString: 'mcp.rpcRequest',
  fields: { jsonrpc: 'string', id: 'raw', method: 'string', params: 'raw' },
};

/** Go's rpcResponse struct: field order jsonrpc, id, result, error (omitempty). */
function rpcResponse(id: Buffer | undefined, result?: unknown, error?: { code: number; message: string }) {
  const m = new Map<string, unknown>();
  m.set('jsonrpc', '2.0');
  if (id && id.length > 0) m.set('id', new RawJSON(id));
  if (result !== undefined) m.set('result', result);
  if (error !== undefined) m.set('error', new Map<string, unknown>([['code', error.code], ['message', error.message]]));
  return m;
}

/** Go writeJSON: json.Encoder output (trailing newline) with this content type. */
export function writeJSON(status: number, v: unknown, extraHeaders: HeadersInit = {}): Response {
  const h = new Headers(extraHeaders);
  h.set('Content-Type', 'application/json; charset=utf-8');
  const body = goMarshal(v) + '\n';
  // net/http sets Content-Length only when the whole reply fit in its
  // 2048-byte pre-chunking buffer; larger replies go out chunked.
  const n = Buffer.byteLength(body);
  if (n <= GO_CHUNKING_BUFFER) h.set('Content-Length', String(n));
  return new Response(body, { status, headers: h });
}

const GO_CHUNKING_BUFFER = 2048;

function writeRPCError(code: number, message: string): Response {
  return writeJSON(200, rpcResponse(undefined, undefined, { code, message }));
}

/** 202 with no body (Go: w.WriteHeader(http.StatusAccepted)). */
function accepted(): Response {
  return goResponse(null, 202);
}

/** chi's default 405: one Allow header per registered method, empty body. */
export function methodNotAllowed(allow: string[], method = 'GET'): Response {
  const h = new Headers();
  for (const m of allow) h.append('Allow', m);
  return goResponse(null, 405, h, method);
}

type BodyResult = { ok: true; body: Buffer } | { ok: false; readError: string } | { ok: false; tooLarge: true };

/**
 * io.ReadAll(io.LimitReader(r.Body, MaxBody+1)) behind chi's
 * middleware.RequestSize(MaxBody) (http.MaxBytesReader). In Go production
 * the MaxBytesReader always fires first, so an oversize body yields
 * "read body: http: request body too large" (-32700), never the handler's
 * own -32600 branch. hooks.server.ts may already wrap the body with
 * MaxBytesError; we enforce the same limit here in case it doesn't.
 */
async function readBody(request: Request, maxBody: number): Promise<BodyResult> {
  const limit = maxBody + 1;
  const stream = request.body;
  if (!stream) return { ok: true, body: Buffer.alloc(0) };
  const declared = Number(request.headers.get('content-length'));
  const prealloc = Number.isFinite(declared) && declared > 0 && declared <= limit ? declared : 0;
  let buf = Buffer.allocUnsafe(prealloc || Math.min(limit, 64 * 1024));
  let n = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (n + value.length > maxBody && maxBody > 0) {
        // Go's MaxBytesReader: more than MaxBody bytes is an error.
        await reader.cancel().catch(() => { /* stream already closed or errored */ });
        return { ok: false, readError: 'http: request body too large' };
      }
      const take = Math.min(value.length, limit - n);
      if (n + take > buf.length) {
        const grown = Buffer.allocUnsafe(Math.min(limit, Math.max(buf.length * 2, n + take)));
        buf.copy(grown, 0, 0, n);
        buf = grown;
      }
      buf.set(value.subarray(0, take), n);
      n += take;
      if (n >= limit) {
        await reader.cancel().catch(() => { /* stream already closed or errored */ });
        return { ok: false, tooLarge: true };
      }
    }
  } catch (e) {
    return { ok: false, readError: (e as Error)?.message ?? String(e) };
  } finally {
    reader.releaseLock?.();
  }
  return { ok: true, body: buf.subarray(0, n) };
}

export class McpServer {
  readonly store: Store;
  readonly publicUrl: string;
  readonly maxBody: number;
  readonly issuer: string;
  readonly converter: Converter | null;
  readonly secretRedactionEnabled: boolean;

  constructor(o: McpServerOptions) {
    this.store = o.store;
    this.publicUrl = o.publicUrl;
    this.maxBody = o.maxBody;
    this.issuer = o.issuer;
    this.converter = o.converter ?? null;
    this.secretRedactionEnabled = o.secretRedactionEnabled ?? false;
  }

  /**
   * POST /mcp. `cc.client` is who wrong password guesses count against
   * (password.ts clientKey); the route passes it.
   */
  async handle(request: Request, identity: Identity, cc?: CallContext): Promise<Response> {
    const rb = await readBody(request, this.maxBody);
    if (!rb.ok) {
      if ('readError' in rb) return writeRPCError(-32700, 'read body: ' + rb.readError);
      return writeRPCError(-32600, 'body exceeds limit');
    }
    const body = rb.body;

    // Per spec, the body may be a single message or an array (batch).
    const start = skipSpace(body, 0);
    if (start >= body.length) return writeRPCError(-32700, 'empty body');
    const syntaxErr = checkValid(body);
    if (body[start] === 0x5b) {
      if (syntaxErr !== null) return writeRPCError(-32700, 'parse: ' + syntaxErr);
      const { value: batch, error } = unmarshalStructArray(body, RPC_REQUEST);
      if (error !== null) return writeRPCError(-32700, 'parse: ' + error);
      const responses: unknown[] = [];
      for (const msg of batch) {
        const resp = await this.dispatch(identity, msg, cc);
        if (resp) responses.push(resp);
      }
      // All notifications? Return 202 with no body, per JSON-RPC 2.0.
      if (responses.length === 0) return accepted();
      return writeJSON(200, responses);
    }
    if (syntaxErr !== null) return writeRPCError(-32700, 'parse: ' + syntaxErr);
    const { value: msg, error } = unmarshalStruct(body, RPC_REQUEST, true);
    if (error !== null) return writeRPCError(-32700, 'parse: ' + error);
    const resp = await this.dispatch(identity, msg, cc);
    if (!resp) return accepted();
    return writeJSON(200, resp);
  }

  /** GET /mcp: server-initiated streaming is not supported. */
  handleGet(): Response {
    return httpError('GET not supported on /mcp; use POST with JSON-RPC', 405, { Allow: 'POST' });
  }

  /**
   * Returns the response, or null for notifications (no id, or id null).
   * Like Go, the method still runs for a notification (a tools/call
   * without an id uploads and then answers nothing).
   */
  async dispatch(identity: Identity, req: Decoded, cc?: CallContext) {
    const id = req.id as Buffer | undefined;
    const method = req.method ? (req.method as Buffer).toString('utf8') : '';
    const isNotification = !id || id.length === 0 || id.toString('latin1') === 'null';
    let result: unknown;
    let error: { code: number; message: string } | undefined;

    switch (method) {
      case 'initialize':
        result = {
          protocolVersion: PROTOCOL_VERSION,
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          capabilities: { tools: {} },
          instructions: INSTRUCTIONS,
        };
        break;
      case 'ping':
        result = {};
        break;
      case 'tools/list':
        result = { tools: toolDescriptors() };
        break;
      case 'tools/call': {
        const out = await callTool(this, identity, req.params as Buffer | undefined, cc);
        if ('rpcError' in out) error = { code: -32000, message: out.rpcError };
        else result = out.result;
        break;
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
      case 'notifications/progress':
        // no-op acknowledgements (with an id: a response with neither
        // result nor error, as Go emits)
        break;
      default:
        if (isNotification) return null;
        error = { code: -32601, message: 'method not found: ' + method };
    }
    if (isNotification) return null;
    return rpcResponse(id, result, error);
  }

  /**
   * GET /.well-known/oauth-protected-resource
   * (https://datatracker.ietf.org/doc/html/draft-ietf-oauth-resource-metadata).
   */
  protectedResourceMetadata(): Response {
    const resource = trimRightSlash(this.publicUrl);
    const doc: Record<string, unknown> = { resource: resource + '/mcp' };
    if (this.issuer !== '') doc.authorization_servers = [this.issuer];
    doc.bearer_methods_supported = ['header'];
    return writeJSON(200, doc);
  }

  // --- helpers used by the tools ---

  urlFor(id: string): string {
    return trimRightSlash(this.publicUrl) + '/' + id;
  }

  /**
   * Shared by upload_text / upload_image / upload_video / upload_file.
   * Throws an Error whose message becomes the tool's isError text.
   */
  async persist(p: PersistArgs): Promise<Paste> {
    if (p.body.length > this.maxBody) throw new Error('body exceeds size limit');
    const expiry = createExpiry(p.expiresIn);
    let pid: string;
    if (p.slug !== '') {
      const err = validateSlug(p.slug);
      if (err) throw err;
      let exists: boolean;
      try { exists = this.store.pasteIdExists(p.slug); }
      catch (e) { throw storageFailure(e, 'upload'); }
      if (exists) throw new ConflictError();
      pid = p.slug;
    } else {
      pid = newId(ID_LENGTH);
    }
    // Paste bytes go to the selected backend; the row
    // follows only once they are acknowledged (paste#21).
    let written;
    try { written = await this.store.writePasteBytes(pid, p.kind, p.body); }
    catch (e) { throw storageFailure(e, 'upload'); }
    const pp: Paste = {
      id: pid,
      kind: p.kind,
      filename: p.filename,
      contentType: p.contentType,
      size: written.size,
      blobRef: written.ref,
      storage: written.storage,
      language: p.language,
      visibility: normalizeVisibility(p.visibility),
      ownerId: p.owner.userId,
      ownerName: p.owner.username,
      // createPaste stamps now when unset, like Go's zero CreatedAt.
      createdAt: undefined as unknown as Date,
      updatedAt: null,
      expiresAt: expiry > 0 ? new Date(Date.now() + expiry) : null,
      // Stored with the row: the paste never exists unprotected.
      passwordHash: p.password?.hash ?? '',
      passwordGenerated: p.password?.generated ?? false,
      live: p.live ?? false,
      maxViews: p.maxViews ?? null,
      viewsUsed: 0,
      encrypted: false,
    };
    try {
      this.store.createPaste(pp);
    } catch (e) {
      // A competing insert can own the same content-addressed ref.
      // removeBlob preserves versions a committed row still holds.
      try {
        await this.store.removeBlob(pid, written.ref, written.storage);
      } catch {
        // ignored, as in Go
      }
      if (e instanceof ConflictError) throw e;
      throw storageFailure(e, 'upload');
    }
    return pp;
  }
}

export interface PersistArgs {
  body: Buffer;
  kind: PasteKind;
  filename: string;
  contentType: string;
  language: string;
  visibility: Visibility;
  slug: string;
  expiresIn: string;
  owner: Identity;
  /** Prepared by the tool (hash + whether generated); omitted = no password. */
  live?: boolean;
  password?: ToolPassword;
  maxViews?: number | null;
}

function trimRightSlash(s: string): string {
  return s.replace(/\/+$/, '');
}

export type { ToolResult };
export { toolDescriptors };
