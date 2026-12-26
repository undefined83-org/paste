// Go: web.go agentSummary — the view model for /agents and /agents/{slug}.
import type { APIToken } from '#lib/server/storage/index.ts';
import { agentDisplayName, agentSlug, lastUsedHuman } from '#lib/format.ts';

export interface AgentSummary {
  name: string;
  slug: string;
  kind: string;
  description: string;
  hash: string;
  createdAt: Date;
  lastUsed: Date | null;
  lastUsedHum: string;
  keyCount: number;
  expiresAt: Date | null;
  scopes: APIToken['scopes'];
}

export function agentSummary(t: APIToken, now = Date.now()): AgentSummary {
  return {
    name: agentDisplayName(t.name),
    slug: agentSlug(t.name, t.hash),
    kind: 'MCP client',
    description: 'API token. Use the bearer value on the REST API and /mcp.',
    hash: t.hash,
    createdAt: t.createdAt,
    lastUsed: t.lastUsed,
    lastUsedHum: lastUsedHuman(t.lastUsed, now),
    keyCount: 1,
    expiresAt: t.expiresAt,
    scopes: t.scopes,
  };
}

export const agentSummaries = (toks: APIToken[]) => toks.map((t) => agentSummary(t));
