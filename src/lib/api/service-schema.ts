// Schemas of the routes outside /api (paste#61): the MCP endpoint, its OAuth
// discovery document, the auth counters and the moderation form.
// Imports only zod.
import { z } from 'zod';

/** RFC 9728 protected resource metadata for /mcp. */
export const protectedResource = z
  .object({
    resource: z.string(),
    authorization_servers: z.array(z.string()).optional(),
    bearer_methods_supported: z.array(z.literal('header')),
  })
  .strict();

/** In-process sign-in and session counts since the process started. */
export const authCounters = z
  .object({
    since: z.string(),
    counts: z.record(z.string(), z.number().int()),
    revision: z.string().optional(),
  })
  .strict();

const rpcId = z.union([z.string(), z.number(), z.null()]);

/** One JSON-RPC 2.0 message. Without an id it is a notification and gets no answer. */
export const rpcMessage = z.object({
  jsonrpc: z.literal('2.0'),
  id: rpcId.optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

/** A single message or a batch. */
export const rpcRequest = z.union([rpcMessage, z.array(rpcMessage)]);

const rpcAnswer = z
  .object({
    jsonrpc: z.literal('2.0'),
    id: rpcId.optional(),
    result: z.unknown().optional(),
    error: z.object({ code: z.number().int(), message: z.string() }).strict().optional(),
  })
  .strict();

/** The answer to a message, or the answers to a batch's non-notifications. */
export const rpcResponse = z.union([rpcAnswer, z.array(rpcAnswer)]);

/** POST /moderate/live-pages form. */
export const livePagesForm = z.object({ enabled: z.enum(['true', 'false']).optional() });

export type ProtectedResource = z.output<typeof protectedResource>;
export type AuthCountersBody = z.output<typeof authCounters>;
