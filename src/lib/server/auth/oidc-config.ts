// Generic OpenID Connect settings for self-hosters (paste#83).
// Kept separate from config.ts to keep the config module under the line limit.

/** Generic OpenID Connect sign-in settings (explicit endpoints, no runtime discovery). */
export interface OidcConfig {
  issuer: string; // OIDC_ISSUER
  clientId: string; // OIDC_CLIENT_ID
  clientSecret: string; // OIDC_CLIENT_SECRET
  authorizationEndpoint: string; // OIDC_AUTHORIZATION_URL
  tokenEndpoint: string; // OIDC_TOKEN_URL
  jwksUri: string; // OIDC_JWKS_URL
  scopes: string[]; // OIDC_SCOPES (default openid profile email)
  /** OIDC_ALLOWED_USERS: lowercase sub, username, or email allowlist; empty = any verified user. */
  allowedUsers: string[];
}

type Env = Readonly<Record<string, string | undefined>>;

/** Parse generic OIDC settings from an env record using the config module's secret reader. */
export function parseOidcConfig(env: Env, readSecret: (env: Env, key: string) => string): OidcConfig {
  return {
    issuer: (env.OIDC_ISSUER ?? '').trim().replace(/\/+$/, ''),
    clientId: (env.OIDC_CLIENT_ID ?? '').trim(),
    clientSecret: readSecret(env, 'OIDC_CLIENT_SECRET'),
    authorizationEndpoint: (env.OIDC_AUTHORIZATION_URL ?? '').trim(),
    tokenEndpoint: (env.OIDC_TOKEN_URL ?? '').trim(),
    jwksUri: (env.OIDC_JWKS_URL ?? '').trim(),
    scopes: (env.OIDC_SCOPES ?? 'openid profile email').split(/[\s,]+/).filter(Boolean),
    allowedUsers: (env.OIDC_ALLOWED_USERS ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  };
}

/** Generic OIDC settings are all set or all absent; every endpoint must be https. */
export function validateOidc(c: { oidc: OidcConfig }): void {
  const o = c.oidc;
  const required: [string, string][] = [
    ['OIDC_ISSUER', o.issuer],
    ['OIDC_CLIENT_ID', o.clientId],
    ['OIDC_CLIENT_SECRET', o.clientSecret],
    ['OIDC_AUTHORIZATION_URL', o.authorizationEndpoint],
    ['OIDC_TOKEN_URL', o.tokenEndpoint],
    ['OIDC_JWKS_URL', o.jwksUri],
  ];
  const missing = required.filter(([, v]) => v === '').map(([name]) => name);
  if (missing.length === required.length) return;
  if (missing.length) {
    throw new Error(`OIDC settings are incomplete: set ${missing.join(', ')}, or none of them`);
  }
  for (const [name, raw] of required.filter(([k]) => !k.includes('CLIENT_'))) {
    const u = URL.canParse(raw) ? new URL(raw) : null;
    if (u?.protocol !== 'https:') throw new Error(`${name} must be an https URL`);
  }
}
