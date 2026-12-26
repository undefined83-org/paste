// Request and response schemas of the token, admin, provisioning, preview
// and slug routes (paste#61). Imports only zod and other schema files.
import { z } from 'zod';
import { goBool, goOptString, goString, goStrings } from './go-json';
import { time } from './paste-schema';

export const tokenScope = z.enum(['read', 'write', 'provision']);

/** A user as the admin API lists it. */
export const user = z.strictObject({
  id: z.string(),
  username: z.string(),
  name: z.string().optional(),
  email: z.string().optional(),
  is_admin: z.boolean(),
  /** "gitlab" or "local". */
  source: z.string(),
  created_at: time,
  active: z.boolean(),
  deactivated_at: z.optional(time),
});

export const userList = z.strictObject({ users: z.array(user) });

/** POST /api/admin/users: a local account. An existing local account with this username answers 200. */
export const createUserJson = z.object({
  username: goString(),
  name: goString(),
  email: goString(),
  is_admin: goBool(),
});

/** An API token, never its secret. */
export const token = z.strictObject({
  hash: z.string(),
  user_id: z.string(),
  name: z.string().optional(),
  created_at: time,
  last_used: z.optional(time),
  /** null: it never expires. */
  expires_at: z.nullable(time),
  scopes: z.array(tokenScope),
});

export const tokenList = z.strictObject({ tokens: z.array(token) });

/** POST /api/tokens and POST /api/admin/users/{user_id}/tokens. The body is optional. */
export const mintTokenJson = z.object({
  name: goString(),
  /** RFC 3339 time, a duration such as "30d", or "never". */
  expires_at: goOptString(),
  scopes: goStrings(),
});

/** A new token, the only answer that shows its secret. */
export const mintedToken = z.strictObject({
  token: z.string(),
  hash: z.string(),
  user_id: z.string(),
  name: z.string().optional(),
  created_at: time,
  expires_at: z.nullable(time),
  scopes: z.array(tokenScope),
});

/** POST /api/provision/agents: an agent account this provisioner owns, with a fresh token. */
export const provisionAgentJson = z.object({
  username: goString(),
  name: goString(),
  expires_at: goOptString(),
});

export const provisionedAgent = z.strictObject({
  user_id: z.string(),
  username: z.string(),
  /** false when the account already existed and only its token was replaced. */
  created: z.boolean(),
  token: z.string(),
  hash: z.string(),
  name: z.string(),
  created_at: time,
  expires_at: z.nullable(time),
  scopes: z.array(tokenScope),
});

/** POST /api/preview: Markdown rendered as the view page would. */
export const previewJson = z.object({
  content: goString(),
  /** Also return the interactive parts, when the site allows them. */
  live: goBool(),
});

export const previewResult = z.strictObject({
  html: z.string(),
  liveParts: z
    .array(
      z.union([
        z.strictObject({ html: z.string() }),
        z.strictObject({ source: z.string(), block: z.number().int(), document: z.string() }),
      ]),
    )
    .optional(),
});

export type User = z.output<typeof user>;
export type Token = z.output<typeof token>;
export type MintedToken = z.output<typeof mintedToken>;
export type ProvisionedAgent = z.output<typeof provisionedAgent>;
export type PreviewResult = z.output<typeof previewResult>;
