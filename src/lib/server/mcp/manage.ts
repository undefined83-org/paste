// Owner-only MCP read/list/update handlers (upstream-tracker#40).
import { attachmentPayload } from './attachments';
import { storageFailure } from './errors';
import { GoBytes, goQuote, type StructSpec } from './gojson';
import type { McpServer } from './server';
import {
  bytes,
  decodeArgs,
  errMsg,
  errorResult,
  goTrimLower,
  metaPayload,
  parseToolVisibility,
  str,
  toolGate,
  uploadResultPayload,
  withMedia,
  type CallContext,
  type ToolResult,
} from './tools';
import { contentTypeFor, stageContent, textContentTypeFor } from '#lib/server/api/api.ts';
import { parseExpiry } from '#lib/server/api/expiry.ts';
import type { Identity } from '#lib/server/auth/identity.ts';
import { NO_PASSWORD, preparePassword, type PreparedPassword } from '#lib/server/password.ts';
import { maybeRedactUpload } from '#lib/server/secret-redaction.ts';
import {
  ExpiredError,
  NotFoundError,
  canAccess,
  type Paste,
  type PasteKind,
  type Visibility,
} from '#lib/server/storage/index.ts';

const MAX_INLINE_TEXT_BYTES = 256 << 10;
const MAX_LINE_SLICE_READ_BYTES = 2 << 20;

export const GET_ARGS: StructSpec = {
  name: 'getArgs',
  typeString: 'mcp.getArgs',
  fields: { id: 'string', password: 'string', start_line: 'int', end_line: 'int', include_attachments: 'bool' },
};

function sliceLines(
  rawText: string,
  startArg: number | undefined,
  endArg: number | undefined,
  sourceTruncated: boolean,
): {
  content: string;
  lineRange: { start_line: number; end_line: number; total_lines: number; truncated: boolean };
} {
  const lines = rawText.split('\n');
  const totalLines = lines.length;
  const start = startArg ?? 1;
  const end = Math.min(endArg ?? totalLines, totalLines);
  let content = start <= totalLines ? lines.slice(start - 1, end).join('\n') : '';
  let truncated = sourceTruncated;
  if (Buffer.byteLength(content, 'utf8') > MAX_INLINE_TEXT_BYTES) {
    content = Buffer.from(content, 'utf8').subarray(0, MAX_INLINE_TEXT_BYTES).toString('utf8');
    truncated = true;
  }
  return { content, lineRange: { start_line: start, end_line: end, total_lines: totalLines, truncated } };
}

export async function toolGetPaste(
  s: McpServer,
  identity: Identity,
  raw: Buffer | undefined,
  cc: CallContext,
): Promise<ToolResult> {
  const d = decodeArgs(raw, GET_ARGS);
  if ('err' in d) return d.err;
  const id = str(d.a.id);
  if (id === '') return errorResult('id is required');
  const hasStart = d.a.start_line !== undefined;
  const hasEnd = d.a.end_line !== undefined;
  const startLine = hasStart ? (d.a.start_line as number) : undefined;
  const endLine = hasEnd ? (d.a.end_line as number) : undefined;
  if (startLine !== undefined && startLine < 1) return errorResult('start_line must be >= 1');
  if (endLine !== undefined && endLine < 1) return errorResult('end_line must be >= 1');
  if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
    return errorResult('end_line must be >= start_line');
  }
  let p: Paste;
  try {
    p = s.store.getPaste(id);
  } catch (e) {
    if (e instanceof NotFoundError || e instanceof ExpiredError) return errorResult('paste not found');
    return errorResult(storageFailure(e).message);
  }
  if (!canAccess(p, identity.userId)) return errorResult('paste not found');
  const denied = await toolGate(p, identity, str(d.a.password), cc, s.store.guesses);
  if (denied) return denied;
  if ((hasStart || hasEnd) && p.kind !== 'text') {
    return errorResult('start_line/end_line are only supported for text pastes');
  }
  let burned = false;
  if (p.maxViews != null) {
    const consumed = s.store.consumeView(p.id);
    if (!consumed.allowed) return errorResult('paste not found');
    p.viewsUsed = p.maxViews - (consumed.remaining ?? 0);
    burned = consumed.burned;
  }
  const out = withMedia(s, p, await metaPayload(s, p));
  if (p.kind === 'text' && (hasStart || hasEnd)) {
    try {
      const cap = Math.min(p.size, MAX_LINE_SLICE_READ_BYTES);
      const buf = await s.store.readPasteHead(p, cap);
      const sliced = sliceLines(buf.toString('utf8'), startLine, endLine, p.size > MAX_LINE_SLICE_READ_BYTES);
      out.content = sliced.content;
      out.line_range = sliced.lineRange;
    } catch {
      // Unreadable content is omitted, as for a missing filesystem blob.
    }
  } else if (p.kind === 'text' && p.size <= MAX_INLINE_TEXT_BYTES) {
    try {
      out.content = new GoBytes(await s.store.readPasteHead(p, p.size));
    } catch {
      // Unreadable content is omitted, as for a missing filesystem blob.
    }
  }
  if (d.a.include_attachments === true) {
    try {
      out.attachments = s.store.listAttachments(p.id).map((at) => attachmentPayload(s, at));
    } catch (e) {
      return errorResult(storageFailure(e).message);
    }
  }
  if (burned) {
    try {
      await s.store.deletePaste(p.id);
    } catch (e) {
      if (!(e instanceof NotFoundError)) return errorResult(storageFailure(e).message);
    }
  }
  return {
    content: [{ type: 'text', text: `Paste ${p.id} — ${p.kind}, ${p.size} bytes\n${s.urlFor(p.id)}` }],
    structuredContent: out,
  };
}

// list_pastes

const LIST_ARGS: StructSpec = {
  name: 'listArgs',
  typeString: 'mcp.listArgs',
  fields: { limit: 'int', cursor: 'string', kind: 'string', visibility: 'string' },
};

function parseToolKind(s: string): PasteKind | '' {
  switch (goTrimLower(s)) {
    case '': return '';
    case 'text': return 'text';
    case 'image': return 'image';
    case 'video': return 'video';
    case 'file': return 'file';
    default: throw new Error(`invalid kind ${goQuote(s)} (want text|image|video|file)`);
  }
}

function encodeListCursor(p: Paste): string {
  const payload = JSON.stringify({ c: Math.floor(p.createdAt.getTime() / 1000), i: p.id });
  return Buffer.from(payload, 'utf8').toString('base64url');
}

function decodeListCursor(raw: string): { createdAt: number; id: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new Error('invalid cursor');
  }
  const obj = parsed as { c?: unknown; i?: unknown } | null;
  if (!obj || typeof obj !== 'object' || typeof obj.c !== 'number' || !Number.isInteger(obj.c)
    || typeof obj.i !== 'string' || obj.i === '') {
    throw new Error('invalid cursor');
  }
  return { createdAt: obj.c, id: obj.i };
}

export async function toolListPastes(
  s: McpServer,
  identity: Identity,
  raw: Buffer | undefined,
): Promise<ToolResult> {
  let limit = 0;
  let kind: PasteKind | '' = '';
  let visibility: Visibility | '' = '';
  let before: { createdAt: number; id: string } | undefined;
  if (raw && raw.length > 0) {
    const d = decodeArgs(raw, LIST_ARGS);
    if ('err' in d) return d.err;
    limit = (d.a.limit as number | undefined) ?? 0;
    try {
      kind = parseToolKind(str(d.a.kind));
      const visRaw = str(d.a.visibility);
      if (visRaw !== '') visibility = parseToolVisibility(visRaw);
      const curRaw = str(d.a.cursor).trim();
      if (curRaw !== '') before = decodeListCursor(curRaw);
    } catch (e) {
      return errorResult(errMsg(e));
    }
  }
  if (limit <= 0) limit = 20;
  const pageCap = limit > 200 ? 50 : limit;
  const fetchLimit = pageCap < 200 ? pageCap + 1 : 200;
  let pastes: Paste[];
  try {
    pastes = s.store.listPastes({ ownerId: identity.userId, kind, visibility, before, limit: fetchLimit });
  } catch (e) {
    return errorResult(storageFailure(e).message);
  }
  const hasMore = pageCap < 200 && pastes.length > pageCap;
  if (hasMore) pastes = pastes.slice(0, pageCap);
  const rows: unknown[] = [];
  let sb = '';
  for (const p of pastes) {
    rows.push(await metaPayload(s, p));
    sb += `${p.id}  ${p.kind}  ${p.size}  ${s.urlFor(p.id)}\n`;
  }
  if (sb.length === 0) sb = '(no pastes)';
  const structured: Record<string, unknown> = { pastes: rows };
  if (hasMore && pastes.length > 0) structured.next_cursor = encodeListCursor(pastes[pastes.length - 1]);
  return {
    content: [{ type: 'text', text: sb }],
    structuredContent: structured,
  };
}

// update_paste (upstream#17 + watchdog#40)

const UPDATE_ARGS: StructSpec = {
  name: 'updateArgs',
  typeString: 'mcp.updateArgs',
  fields: {
    id: 'string', content: 'string', filename: 'string', language: 'string', live: 'bool',
    visibility: 'string', expires_in: 'string', password: 'string', generate_password: 'bool',
  },
};

export async function toolUpdatePaste(
  s: McpServer,
  identity: Identity,
  raw: Buffer | undefined,
): Promise<ToolResult> {
  const d = decodeArgs(raw, UPDATE_ARGS);
  if ('err' in d) return d.err;
  const a = d.a;
  const id = str(a.id);
  if (id === '') return errorResult('id is required');
  const hasContent = a.content !== undefined;
  const content = bytes(a.content);
  if (hasContent && content.length === 0) return errorResult('content is required');
  const hasMetaChange = a.filename !== undefined || a.language !== undefined || a.live !== undefined
    || a.visibility !== undefined || a.expires_in !== undefined
    || a.password !== undefined || a.generate_password === true;
  if (!hasContent && !hasMetaChange) return errorResult('content is required');

  let visibility: Visibility | undefined;
  if (a.visibility !== undefined) {
    const rawVis = str(a.visibility);
    if (goTrimLower(rawVis) === '') {
      return errorResult(`invalid visibility ${goQuote(rawVis)} (want public|unlisted|private)`);
    }
    try { visibility = parseToolVisibility(rawVis); } catch (e) { return errorResult(errMsg(e)); }
  }
  let expiry: number | undefined;
  if (a.expires_in !== undefined) {
    try { expiry = parseExpiry(str(a.expires_in)); } catch (e) { return errorResult(errMsg(e)); }
  }
  let password: PreparedPassword | null = null;
  const generate = a.generate_password === true;
  if (a.password !== undefined || generate) {
    try {
      const pwStr = str(a.password);
      const clearPw = a.password !== undefined && pwStr === '' && !generate;
      password = clearPw ? NO_PASSWORD : await preparePassword(pwStr, generate);
    } catch (e) {
      return errorResult(errMsg(e));
    }
  }

  let p: Paste;
  try {
    p = s.store.getPaste(id);
  } catch (e) {
    if (e instanceof ExpiredError) {
      return errorResult(canAccess(e.paste, identity.userId) ? 'paste expired' : 'paste not found');
    }
    if (e instanceof NotFoundError) return errorResult('paste not found');
    return errorResult(storageFailure(e).message);
  }
  if (!canAccess(p, identity.userId)) return errorResult('paste not found');
  if (p.ownerId === '' || p.ownerId !== identity.userId) return errorResult('forbidden: not your paste');
  if (hasContent && p.kind !== 'text') {
    return errorResult(`this paste is a ${p.kind} file; its content cannot be replaced with text`);
  }

  let body: Buffer | null = null;
  let redactionsCount = 0;
  if (hasContent) {
    const nextFilename = a.filename !== undefined ? str(a.filename) : p.filename;
    const ct = await contentTypeFor(nextFilename, content, p.kind);
    const redacted = maybeRedactUpload(s.secretRedactionEnabled, content, p.kind, ct, nextFilename);
    body = redacted.buffer;
    redactionsCount = redacted.redactionsCount;
    if (body.length > s.maxBody) return errorResult('body exceeds size limit');
  }
  const staged = body ? { ...p } : null;
  let written = false;
  let committed = false;
  try {
    if (staged && body) {
      await stageContent(s.store, staged, body);
      written = true;
    }
    p = s.store.getPaste(id);
    if (!canAccess(p, identity.userId)) return errorResult('paste not found');
    if (p.ownerId === '' || p.ownerId !== identity.userId) return errorResult('forbidden: not your paste');
    if (staged && p.kind !== 'text') {
      return errorResult(`this paste is a ${p.kind} file; its content cannot be replaced with text`);
    }
    if (a.filename !== undefined) p.filename = str(a.filename);
    if (a.language !== undefined) p.language = str(a.language);
    if (visibility !== undefined) p.visibility = visibility;
    if (expiry !== undefined) p.expiresAt = expiry > 0 ? new Date(Date.now() + expiry) : null;
    if (staged) {
      p.size = staged.size;
      p.blobRef = staged.blobRef;
      p.storage = staged.storage;
      p.contentType = textContentTypeFor(p.filename);
    }
    if (a.live !== undefined) p.live = a.live === true;
    p.updatedAt = new Date();
    await s.store.updatePaste(p, staged !== null);
    committed = true;
    if (password) {
      s.store.setPastePassword(p.id, password.hash, password.generated);
      p.passwordHash = password.hash;
      p.passwordGenerated = password.generated;
    }
  } catch (e) {
    if (e instanceof ExpiredError) {
      return errorResult(canAccess(e.paste, identity.userId) ? 'paste expired' : 'paste not found');
    }
    if (e instanceof NotFoundError) return errorResult('paste not found');
    return errorResult(storageFailure(e).message);
  } finally {
    if (written && !committed && staged) {
      try { await s.store.removeBlob(id, staged.blobRef, staged.storage); } catch { /* best effort */ }
    }
  }
  return uploadResultPayload(s, p, password ?? undefined, redactionsCount);
}
