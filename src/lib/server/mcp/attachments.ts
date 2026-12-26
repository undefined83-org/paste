// MCP tools for per-paste attachments (Go: internal/mcp/attachments.go), so
// agents can post one markdown report that inline-references multiple
// images instead of fragmenting across separate paste URLs.
import { storageFailure } from './errors';
import type { Identity } from '#lib/server/auth/identity.ts';
import { detectContentType, goExt, typeByExtension } from '#lib/server/api/mime.ts';
import {
  ExpiredError,
  NotFoundError,
  canAccess,
  validateAttachmentName,
  type Attachment,
  type Paste,
} from '#lib/server/storage/index.ts';
import { decodeBase64 } from './base64';
import type { StructSpec } from './gojson';
import type { McpServer } from './server';
import { bytes, decodeArgs, errMsg, errorResult, formatTime, okText, str, toolGate, type CallContext, type ToolResult } from './tools';
import { redactUploadBuffer } from '#lib/server/secret-redaction.ts';

// add_attachment

const ADD_ATTACHMENT_ARGS: StructSpec = {
  name: 'addAttachmentArgs',
  typeString: 'mcp.addAttachmentArgs',
  fields: { paste_id: 'string', name: 'string', content: 'string', content_type: 'string' },
};

export async function toolAddAttachment(s: McpServer, identity: Identity, raw: Buffer | undefined): Promise<ToolResult> {
  const d = decodeArgs(raw, ADD_ATTACHMENT_ARGS);
  if ('err' in d) return d.err;
  const a = d.a;
  const pasteId = str(a.paste_id);
  const name = str(a.name);
  if (pasteId === '') return errorResult('paste_id is required');
  if (name === '') return errorResult('name is required');
  const verr = validateAttachmentName(name);
  if (verr) return errorResult(verr.message);
  const content = bytes(a.content);
  if (content.length === 0) return errorResult('content is required (base64)');
  let body: Buffer;
  try {
    body = decodeBase64(content);
  } catch (e) {
    return errorResult('decode content: ' + errMsg(e));
  }

  let p: Paste;
  try {
    p = s.store.getPaste(pasteId);
  } catch (e) {
    if (e instanceof NotFoundError || e instanceof ExpiredError) return errorResult('paste not found');
    return errorResult(storageFailure(e).message);
  }
  if (!canAccess(p, identity.userId)) return errorResult('paste not found');
  if (p.ownerId === '' || p.ownerId !== identity.userId) return errorResult('forbidden: not your paste');

  let ct = str(a.content_type);
  if (ct === '') ct = typeByExtension(goExt(name));
  if (ct === '') ct = await detectContentType(body);

  let redactionsCount = 0;
  if (s.secretRedactionEnabled) {
    const redacted = redactUploadBuffer(body, 'file', ct, name);
    body = redacted.buffer;
    redactionsCount = redacted.redactionsCount;
  }
  if (body.length > s.maxBody) return errorResult('body exceeds size limit');

  let at: Attachment;
  try {
    // The streaming writer is the one that reaches the object store.
    at = await s.store.addAttachmentStream(pasteId, name, ct, [body]);
  } catch (e) {
    return errorResult(storageFailure(e).message);
  }
  return attachmentResult(s, at, redactionsCount);
}

// list_attachments

const LIST_ATTACHMENTS_ARGS: StructSpec = {
  name: 'listAttachmentsArgs',
  typeString: 'mcp.listAttachmentsArgs',
  fields: { paste_id: 'string', password: 'string' },
};

export async function toolListAttachments(s: McpServer, identity: Identity, raw: Buffer | undefined, cc: CallContext): Promise<ToolResult> {
  const d = decodeArgs(raw, LIST_ATTACHMENTS_ARGS);
  if ('err' in d) return d.err;
  const pasteId = str(d.a.paste_id);
  if (pasteId === '') return errorResult('paste_id is required');
  let p: Paste;
  try {
    p = s.store.getPaste(pasteId);
  } catch (e) {
    if (e instanceof NotFoundError || e instanceof ExpiredError) return errorResult('paste not found');
    return errorResult(storageFailure(e).message);
  }
  if (!canAccess(p, identity.userId)) return errorResult('paste not found');
  const denied = await toolGate(p, identity, str(d.a.password), cc, s.store.guesses);
  if (denied) return denied;
  let rows: Attachment[];
  try {
    rows = s.store.listAttachments(pasteId);
  } catch (e) {
    return errorResult(storageFailure(e).message);
  }
  const items: unknown[] = [];
  let sb = '';
  for (const at of rows) {
    items.push(attachmentPayload(s, at));
    sb += `${at.name}  ${at.contentType}  ${at.size} bytes  ${attachmentURL(s, at)}\n`;
  }
  if (sb.length === 0) sb = '(no attachments)';
  return {
    content: [{ type: 'text', text: sb }],
    structuredContent: { attachments: items },
  };
}

// delete_attachment

const DELETE_ATTACHMENT_ARGS: StructSpec = {
  name: 'deleteAttachmentArgs',
  typeString: 'mcp.deleteAttachmentArgs',
  fields: { paste_id: 'string', name: 'string' },
};

export async function toolDeleteAttachment(s: McpServer, identity: Identity, raw: Buffer | undefined): Promise<ToolResult> {
  const d = decodeArgs(raw, DELETE_ATTACHMENT_ARGS);
  if ('err' in d) return d.err;
  const pasteId = str(d.a.paste_id);
  const name = str(d.a.name);
  if (pasteId === '' || name === '') return errorResult('paste_id and name are required');
  let p: Paste;
  try {
    p = s.store.getPaste(pasteId);
  } catch (e) {
    if (e instanceof ExpiredError) p = e.paste;
    else if (e instanceof NotFoundError) return errorResult('paste not found');
    else return errorResult(storageFailure(e).message);
  }
  if (!canAccess(p, identity.userId)) return errorResult('paste not found');
  if (p.ownerId === '' || p.ownerId !== identity.userId) return errorResult('forbidden: not your paste');
  try {
    await s.store.removeAttachment(pasteId, name);
  } catch (e) {
    if (e instanceof NotFoundError) return errorResult('attachment not found');
    return errorResult(storageFailure(e).message);
  }
  return okText('deleted ' + pasteId + '/' + name);
}

// shared payload helpers

function attachmentURL(s: McpServer, a: Attachment): string {
  return s.urlFor(a.pasteId) + '/files/' + a.name;
}

export function attachmentPayload(s: McpServer, a: Attachment): Record<string, unknown> {
  return {
    paste_id: a.pasteId,
    name: a.name,
    url: attachmentURL(s, a),
    size: a.size,
    content_type: a.contentType,
    sha256: a.sha256,
    created_at: formatTime(a.createdAt),
    // Convenience field: drop straight into a markdown image reference.
    markdown_ref: '![](attachment://' + a.name + ')',
  };
}

function attachmentResult(s: McpServer, a: Attachment, redactionsCount = 0): ToolResult {
  const url = attachmentURL(s, a);
  const payload = attachmentPayload(s, a);
  const redactNote = redactionsCount > 0 ? `\nNote: ${redactionsCount} secret value(s) were automatically redacted before storage.` : '';
  return {
    content: [
      { type: 'text', text: `Attached ${a.name} (${a.size} bytes) — reference inline with attachment://${a.name}\nURL: ${url}${redactNote}` },
    ],
    structuredContent: payload,
  };
}
