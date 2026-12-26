# Security Policy

## Reporting a Vulnerability

Please report security vulnerabilities privately via GitHub **Private Vulnerability Reporting**:

- https://github.com/undefined83-org/paste/security/advisories/new

Do **not** open public GitHub issues for security reports.

## Response Target

We aim to acknowledge reports within **72 hours** and coordinate a fix and advisory before public disclosure.

## In Scope

- Authentication, generic OIDC, GitLab OAuth, and bearer-token scoping/expiry
- Automatic secret redaction (`PASTE_SECRET_REDACTION_ENABLED`)
- Password-protected, burn-after-reading (`max_views`), and browser E2EE pastes
- Upload handling, HTTP Range / `Content-Disposition`, and `ffmpeg` media conversions
- MCP endpoint (`/mcp`) authorization and input validation
- Default self-hosting configuration (`docker-compose.yml`, `.env.example`)
