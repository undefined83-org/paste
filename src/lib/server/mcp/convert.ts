// MCP tools for the conversion engine (paste#37): the same jobs as POST /api/pastes/{id}/convert
// {source, to}, GET and DELETE /api/convert/jobs/{jobId}, with the same owner-only rules.
import { storageFailure } from './errors';
import type { Identity } from '#lib/server/auth/identity.ts';
import { ConvertError, jobResp } from '#lib/server/convert.ts';
import { ExpiredError, NotFoundError, canAccess, type ConversionJob, type Paste } from '#lib/server/storage/index.ts';
import type { StructSpec } from './gojson';
import type { McpServer } from './server';
import { decodeArgs, errorResult, str, type ToolResult } from './tools';

const CONVERT_ARGS: StructSpec = { name: 'convertArgs', typeString: 'mcp.convertArgs', fields: { id: 'string', source: 'string', to: 'string' } };
const JOB_ARGS: StructSpec = { name: 'jobArgs', typeString: 'mcp.jobArgs', fields: { job_id: 'string' } };

function jobResult(s: McpServer, j: ConversionJob): ToolResult {
  const r = jobResp(s.store, j, s.publicUrl);
  const where = r.state === 'queued' ? `queued, position ${r.position}` : r.state === 'running' ? `running, ${Math.round(r.progress * 100)}%` : r.state;
  const text = `Conversion ${r.id} (${r.source || 'paste file'} to ${r.to}): ${where}${r.output ? `\n${r.output.url}` : ''}${r.error ? `\n${r.error}` : ''}`;
  return { content: [{ type: 'text', text }], structuredContent: r as unknown as Record<string, unknown> };
}

/** convert {id, source?, to}: queues a conversion of the paste's file or an attachment. */
export async function toolConvert(s: McpServer, identity: Identity, raw: Buffer | undefined): Promise<ToolResult> {
  const d = decodeArgs(raw, CONVERT_ARGS);
  if ('err' in d) return d.err;
  const id = str(d.a.id);
  const source = str(d.a.source);
  const to = str(d.a.to);
  if (id === '' || to === '') return errorResult('id and to are required');
  if (!s.converter) return errorResult('conversions are not available on this server');
  let p: Paste;
  try {
    p = s.store.getPaste(id);
  } catch (e) {
    if (e instanceof ExpiredError || e instanceof NotFoundError) return errorResult('paste not found');
    return errorResult(storageFailure(e).message);
  }
  if (!canAccess(p, identity.userId)) return errorResult('paste not found');
  if (p.ownerId === '' || p.ownerId !== identity.userId) return errorResult('forbidden: not your paste');
  try {
    return jobResult(s, await s.converter.submit({ pasteId: id, source, to, ownerId: identity.userId }));
  } catch (e) {
    if (e instanceof NotFoundError) return errorResult(source === '' ? 'paste not found' : 'attachment not found');
    if (e instanceof ConvertError) return errorResult(e.message);
    return errorResult(storageFailure(e).message);
  }
}

function ownJob(s: McpServer, identity: Identity, raw: Buffer | undefined): { j: ConversionJob } | { err: ToolResult } {
  const d = decodeArgs(raw, JOB_ARGS);
  if ('err' in d) return { err: d.err };
  const id = str(d.a.job_id);
  if (id === '') return { err: errorResult('job_id is required') };
  const j = s.store.getJob(id);
  if (!j || identity.userId === '' || j.ownerId !== identity.userId) return { err: errorResult('job not found') };
  return { j };
}

/** convert_status {job_id}: where a job stands. */
export function toolConvertStatus(s: McpServer, identity: Identity, raw: Buffer | undefined): ToolResult {
  const o = ownJob(s, identity, raw);
  if ('err' in o) return o.err;
  return jobResult(s, o.j);
}

/** convert_cancel {job_id}: cancels a queued or running job; nothing is written. */
export function toolConvertCancel(s: McpServer, identity: Identity, raw: Buffer | undefined): ToolResult {
  const o = ownJob(s, identity, raw);
  if ('err' in o) return o.err;
  if (o.j.status !== 'cancelled') {
    const ok = s.converter ? s.converter.cancel(o.j.id) : s.store.cancelJob(o.j.id);
    if (!ok && s.store.getJob(o.j.id)?.status !== 'cancelled') return errorResult(`the job already ended (${s.store.getJob(o.j.id)?.status})`);
  }
  return jobResult(s, s.store.getJob(o.j.id)!);
}
