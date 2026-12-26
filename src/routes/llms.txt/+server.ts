// Machine-readable overview for AI agents (paste#77).
import { app } from '#lib/server/app.ts';
import { methodNotAllowed } from '#lib/server/api/http.ts';
import type { RequestHandler } from './$types';

const DOCS_URL = 'https://github.com/undefined83-org/paste#readme';

function buildBody(publicUrl: string): string {
  const base = publicUrl.replace(/\/+$/, '');
  return [
    '# Paste',
    '',
    '> Self-hosted text, Markdown, image, video, and file paste service with short links, a REST API, and a Streamable HTTP MCP server.',
    '',
    '## MCP Server',
    '',
    `- Endpoint: ${base}/mcp (Streamable HTTP JSON-RPC 2.0, POST with \`Authorization: Bearer <token>\`)`,
    `- OAuth Protected Resource Metadata: ${base}/.well-known/oauth-protected-resource`,
    '- Tools: `upload_text`, `upload_image`, `upload_video`, `upload_file`, `get_paste`, `list_pastes`, `update_paste`, `delete_paste`, `add_attachment`, `list_attachments`, `delete_attachment`, `convert`, `convert_status`, `convert_cancel`',
    '',
    '## REST API',
    '',
    `- Create paste: \`POST ${base}/api/pastes\` (JSON, multipart, or \`text/plain\`)`,
    `- Upload file: \`POST ${base}/api/uploads\` (multipart)`,
    `- Visibility: \`public\`, \`unlisted\` (default, served with \`X-Robots-Tag: noindex, nofollow\`), or \`private\``,
    '',
    '## Documentation',
    '',
    `- [Overview](${DOCS_URL}/)`,
    `- [MCP clients](${DOCS_URL}/integrations/mcp-clients/)`,
    `- [MCP tools reference](${DOCS_URL}/reference/mcp-tools/)`,
    `- [REST API reference](${DOCS_URL}/reference/api/)`,
    `- [Publish from a script](${DOCS_URL}/using/publish-from-a-script/)`,
    '',
  ].join('\n');
}

const HEADERS = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'public, max-age=3600',
  'X-Content-Type-Options': 'nosniff',
};

export const GET: RequestHandler = () => new Response(buildBody(app().config.publicUrl), { status: 200, headers: HEADERS });
export const HEAD: RequestHandler = () => new Response(null, { status: 200, headers: HEADERS });
export const fallback = methodNotAllowed('GET', 'HEAD');
