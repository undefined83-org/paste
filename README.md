# Paste

**Self-hosted developer & AI-agent artifact server with automatic secret redaction, burn-after-reading & browser-encrypted links, rich media/attachments, and a native MCP server.**

One SvelteKit container (TypeScript, Node 22, SQLite + local filesystem or optional S3-compatible object storage). Zero external database and zero telemetry by default.

## Why Paste?

| Capability | Paste | GitHub Gist | PrivateBin | Microbin |
|---|---|---|---|---|
| Self-hosted single container (no DB) | Yes | No | Yes | Yes |
| Automatic secret/token redaction on upload | **Yes** | No | No | No |
| Native MCP server (Claude Code, Cursor, Codex) | **Yes** | No | No | No |
| Burn-after-reading + view-limit links | **Yes** | No | Yes | Yes |
| Zero-knowledge browser E2EE (`#k=...`) | **Yes** | No | Yes | Optional |
| Images, video (Range + H.264), attachments, diffs, JSON tree | **Yes** | Partial | Limited | Partial |
| Generic OIDC + scoped API/MCP tokens | **Yes** | GitHub only | No | Basic |

## 60-second Docker quickstart

```sh
curl -fsSLO https://raw.githubusercontent.com/undefined83-org/paste/main/docker-compose.yml
curl -fsSLO https://raw.githubusercontent.com/undefined83-org/paste/main/.env.example
cp .env.example .env
sed -i "s/^SESSION_SECRET=.*/SESSION_SECRET=$(openssl rand -hex 32)/" .env
sed -i "s/^PASTE_ADMIN_BOOTSTRAP_TOKEN=.*/PASTE_ADMIN_BOOTSTRAP_TOKEN=$(openssl rand -hex 32)/" .env
docker compose up -d
# http://localhost:8080 (secret redaction ON, telemetry OFF)
```

For team SSO, set the six `OIDC_*` variables in `.env` (Authelia, Authentik, Keycloak, Zitadel, Entra, Okta) and register `${PUBLIC_URL}/auth/oidc/callback`.

### Put Paste behind HTTPS (required for HTTPS-only MCP clients)

Many MCP clients require `https://` for remote HTTP endpoints (`/mcp`). Terminate TLS at a reverse proxy in front of port `8080` and set both `PUBLIC_URL` and `TRUST_PROXY` in `.env`:

```dotenv
PUBLIC_URL=https://paste.example.com
TRUST_PROXY=true
```

Restart after editing `.env` (`docker compose up -d`).

**Caddy (`Caddyfile`):**

```caddy
paste.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

**Nginx:**

```nginx
server {
    listen 443 ssl;
    server_name paste.example.com;
    # ssl_certificate / ssl_certificate_key ...

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
    }
}
```

## Connect AI coding agents over MCP

Add Paste's streamable HTTP MCP endpoint (`/mcp`) using your bootstrap or minted API token:

```json
{
  "mcpServers": {
    "paste": {
      "type": "http",
      "url": "https://paste.example.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_PASTE_TOKEN"
      }
    }
  }
}
```

- **Claude Code:** `claude mcp add --transport http paste https://paste.example.com/mcp --header "Authorization: Bearer YOUR_PASTE_TOKEN"`
- **Cursor / Codex:** use the JSON snippet above in `.cursor/mcp.json` or your Codex MCP settings.

### MCP tools (14)

`upload_text`, `upload_image`, `upload_video`, `upload_file`, `get_paste`, `list_pastes`, `update_paste`, `delete_paste`, `add_attachment`, `list_attachments`, `delete_attachment`, `convert`, `convert_status`, `convert_cancel`.

## Features

- **Automatic secret redaction on upload** (`PASTE_SECRET_REDACTION_ENABLED=true` by default in `docker-compose.yml`): scrubs API keys, tokens, and credentials from logs, diffs, and text pastes before storage.
- **Zero-knowledge browser E2EE & burn-after-reading:** AES-256-GCM encryption kept solely in the URL `#k=...` fragment, plus `max_views` (1–100) one-time links with bot-safe reveal gates.
- **Password-protected pastes:** optional password or generated four-word passphrase (scrypt hash, 7-day unlock cookie, rate-limited).
- **Interactive HTML pages:** opt-in sandboxed preview (`sandbox="allow-scripts"`, opaque origin) for single HTML pastes or `html live` Markdown fences.
- **Rich artifacts & media conversions:** `#L` line anchors, `.diff` coloring, collapsible JSON tree, sanitized Markdown, HTTP Range video playback, and optional H.264 / image / audio conversions via `ffmpeg`.
- **Privacy-first discovery:** owner-only `/mine` metadata filter; no global full-text search index over other users' pastes.
- **Flexible auth & scoped tokens:** local bearer tokens (`read` / `write` scopes, optional expiry), generic OpenID Connect (PKCE), or optional GitLab OAuth.
- **Zero telemetry by default:** browser telemetry is completely disabled unless both `OBSERVATORY_ENDPOINT` and `OBSERVATORY_APP_KEY` are explicitly set.

## Key configuration

| Variable | Default | Description |
|---|---|---|
| `LISTEN` | `:8080` | Bind address |
| `PUBLIC_URL` | `http://localhost:8080` | Externally reachable base URL |
| `DATA_DIR` | `./data` | SQLite and blob storage root |
| `SESSION_SECRET` | *required, ≥ 32 bytes* | Signing secret for sessions and unlock cookies |
| `PASTE_SECRET_REDACTION_ENABLED` | `false` (`true` in Compose) | Scrub high-confidence secrets before storage |
| `PASTE_ADMIN_USERNAME` | `local-admin` | Username of the local admin (`local:<username>`) |
| `PASTE_ADMIN_BOOTSTRAP_TOKEN` | — | Seeds the first admin token on startup if none exist |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_AUTHORIZATION_URL`, `OIDC_TOKEN_URL`, `OIDC_JWKS_URL` | — | Optional generic OpenID Connect (all six HTTPS settings or none) |
| `OIDC_SCOPES` | `openid profile email` | Requested OIDC scopes |
| `OIDC_ALLOWED_USERS` | — | Comma-separated allowlist of `sub`, username, or email |
| `GITLAB_URL`, `GITLAB_CLIENT_ID`, `GITLAB_CLIENT_SECRET`, `ALLOWED_USERS` | — | Optional GitLab OAuth 2.0 (PKCE) |
| `MAX_BODY_BYTES` | `419430400` (400 MiB) | Request size cap (`docker-compose.yml` sets 50 MiB) |
| `TRUST_PROXY` | `false` | Honor `X-Forwarded-*` headers behind a reverse proxy |
| `TOKEN_EXPIRY_DAYS` | `90` | Default lifetime for new API tokens (1–36500) |
| `OBJECT_STORE` | `fs` | Upload byte backend: `fs` (`DATA_DIR`) or `s3` (with `S3_*`) |
| `CONVERT_MODE` | `inline` | `inline` runs ffmpeg in-process; `worker` delegates to `paste-worker` |
| `METRICS_PORT` | — | Optional private HTTP port for Prometheus `/metrics` |
| `OBSERVATORY_ENDPOINT`, `OBSERVATORY_APP_KEY` | — | Optional browser telemetry (disabled when unset) |

## API examples

```sh
# Create a password-protected paste with a generated passphrase
curl -X POST https://paste.example.com/api/pastes \
  -H "Authorization: Bearer $PASTE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"content":"secret note","generate_password":true,"expires_in":"7d"}'

# Read a protected paste
curl https://paste.example.com/<id>/raw \
  -H "X-Paste-Password: amber-lantern-quiet-orbit"

# Upload an image or file
curl -X POST https://paste.example.com/api/uploads \
  -H "Authorization: Bearer $PASTE_TOKEN" \
  -F file=@screenshot.png \
  -F expires_in=7d
```

Mint additional API/MCP tokens inside the container:

```sh
docker compose exec paste paste-admin mint-token \
  --data-dir /data --user local:local-admin --name agent --scopes read,write
```

## Security

Please report security issues privately using GitHub **Private Vulnerability Reporting** on this repository.

## License

Licensed under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0`).
