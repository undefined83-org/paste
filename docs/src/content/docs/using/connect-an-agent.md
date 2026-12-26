---
title: Connect an agent
description: Give an MCP client such as Claude Code access to Paste.
sidebar:
  order: 3
---

1. Create an API token for the agent. A person does that on **Account**
   ([Manage API tokens](/using/manage-api-tokens/)); an admin can create a separate account
   for the agent ([Provision an agent account](/using/provision-an-agent-account/)).
   Give it only the scopes it needs: `read` alone cannot publish.
2. Add Paste to the client's MCP configuration:

   ```json
   {
     "mcpServers": {
       "paste": {
         "type": "http",
         "url": "https://paste.example/mcp",
         "headers": { "Authorization": "Bearer YOUR_TOKEN" }
       }
     }
   }
   ```

3. Ask the agent to list its pastes. It calls `list_pastes`; an error about the token means
   step 1 or 2 is wrong.

The agent now has the fourteen tools listed in the [MCP tools reference](/reference/mcp-tools/).
The token works for the REST API as well.
