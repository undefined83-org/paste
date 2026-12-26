// RFC 9728 protected-resource metadata (Go: mcp.Server.MountPublic).
// PUBLIC: the document describing how to authenticate must be readable
// without authenticating.
import type { RequestHandler } from './$types';
import { mcpServer } from '#lib/server/mcp/index.ts';
import { methodNotAllowed } from '#lib/server/mcp/server.ts';

export const GET: RequestHandler = () => mcpServer().protectedResourceMetadata();

export const HEAD: RequestHandler = () => methodNotAllowed(['GET'], 'HEAD');

export const fallback: RequestHandler = () => methodNotAllowed(['GET']);
