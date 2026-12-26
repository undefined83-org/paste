// /mcp — MCP JSON-RPC over streamable HTTP (Go: mcp.Server.Mount).
// hooks.server.ts gates GET/POST with RequireAuthAPI (when OAuth is on) and
// sets locals.identity. chi answered every other method with a bare 405
// before any auth middleware; HEAD is exported explicitly because SvelteKit
// would otherwise route it to GET. chi's Allow lists the methods of every
// tree node that matched the path without the method: /mcp's GET and POST
// (map order, random in Go) and then GET again from the /{id} view route,
// which also matches "/mcp". Go emits three Allow header lines.
import type { RequestHandler } from './$types';
import { mcpServer } from '#lib/server/mcp/index.ts';
import { methodNotAllowed } from '#lib/server/mcp/server.ts';
import { clientKey } from '#lib/server/password.ts';

export const POST: RequestHandler = ({ request, locals, getClientAddress }) =>
  mcpServer().handle(request, locals.identity, { client: clientKey(locals.identity, getClientAddress), requestId: locals.requestId });

export const GET: RequestHandler = () => mcpServer().handleGet();

export const HEAD: RequestHandler = () => methodNotAllowed(['GET', 'POST', 'GET'], 'HEAD');

export const fallback: RequestHandler = () => methodNotAllowed(['GET', 'POST', 'GET']);
