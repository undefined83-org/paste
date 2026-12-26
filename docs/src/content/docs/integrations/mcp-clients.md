---
title: MCP clients
description: The MCP server at /mcp, how clients authenticate, and what they can do.
sidebar:
  order: 1
---

Paste serves the [Model Context Protocol](https://modelcontextprotocol.io) over streamable
HTTP (JSON-RPC 2.0) at `https://paste.example/mcp`.

- **Authentication:** the same bearer tokens as the REST API, in the `Authorization` header.
  Expired or unknown tokens get 401 with a challenge.
- **Discovery:** OAuth-aware clients find the issuer at
  `/.well-known/oauth-protected-resource`.
- **Scopes:** each tool needs `read` or `write`; a read-only token cannot upload.
- **Size:** an upload travels base64-encoded inside one JSON-RPC request, so the largest file
  is about three quarters of the server's request limit.

Set-up steps for a client are in [Connect an agent](/using/connect-an-agent/); every tool and
its arguments are in the [MCP tools reference](/reference/mcp-tools/).

:::caution[Passwords travel with the link]
When an agent asks for a generated passphrase, the tool result includes it once. Send it together with
the link in the same private message; leave protection off for anything shown inline.
:::
