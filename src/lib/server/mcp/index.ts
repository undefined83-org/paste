// Process-wide MCP server bound to the app singletons (Go: the mcp.Server
// built in cmd/server/main.go).
import { app, type App } from '#lib/server/app.ts';
import { McpServer } from './server';

export { McpServer } from './server';

let cached: { a: App; s: McpServer } | null = null;

export function mcpServer(): McpServer {
  const a = app();
  if (cached?.a !== a) {
    cached = {
      a,
      s: new McpServer({
        store: a.store,
        publicUrl: a.config.publicUrl,
        maxBody: a.config.maxBody,
        issuer: a.oauth ? a.oauth.issuer() : '',
        converter: a.converter,
        secretRedactionEnabled: a.config.secretRedactionEnabled,
      }),
    };
  }
  return cached.s;
}
