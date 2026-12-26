// Runtime configuration from environment variables (Go: internal/config).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tokenExpiryDays } from './auth/token-policy';
import { parseOidcConfig, validateOidc, type OidcConfig } from './auth/oidc-config';
import { parseObservatoryConfig, validateObservatory, type ObservatoryConfig } from './observatory';

export { validateObservatory, validateOidc, type ObservatoryConfig, type OidcConfig };

export interface Config {
  // HTTP
  listen: string; // ":8080"
  publicUrl: string; // "https://paste.example"
  trustProxy: boolean; // honor X-Forwarded-* headers

  // Storage
  dataDir: string; // "./data" — sqlite + blob root
  tokenExpiryDays: number;
  maxBody: number; // bytes; default 400 MiB

  // GitLab OAuth
  gitlabUrl: string;
  /** GITLAB_SIGN_IN: false hides GitLab and closes its routes; people then sign in with Zitadel only. */
  gitlabSignIn: boolean;
  gitlabClientId: string;
  gitlabClientSecret: string;
  /** If non-empty, only these GitLab usernames may log in. */
  allowedUsers: string[];

  /** Sign-in through Zitadel beside GitLab (deployment#816); off when `issuer` is ''. */
  zitadel: ZitadelConfig;

  /** Generic OpenID Connect sign-in for self-hosters (paste#83); off when `issuer` is ''. */
  oidc: OidcConfig;
  /** Optional browser telemetry (Observatory); off unless both vars are set. */
  observatory: ObservatoryConfig;

  /** Session signing secret — at least 32 bytes. */
  sessionSecret: string;

  /** Default expiry for the public web upload form, in milliseconds. */

  /** Username of the auto-ensured local admin ("local:<adminUsername>"). */
  adminUsername: string;

  /** If set and the admin has no token yet, seeded as the first admin token. */
  adminBootstrapToken: string;

  /**
   * Where NEW upload bytes (attachments, image/video/file pastes) are
   * written (paste#21): 'fs' = the data directory, 's3' = the bucket below.
   * Text paste bodies always stay in the data directory. Rows already in
   * the bucket are read and deleted whenever the S3 settings are present,
   * whatever this says, so 'fs' with the settings kept is the rollback.
   */
  objectStore: string;
  s3: S3Config;

  /**
   * Where conversion jobs run (paste#38): 'inline' = in the web process (the default, as
   * before); 'worker' = only in the paste-worker container next to it. With 'worker' the web
   * process queues, cancels and reports jobs and never starts ffmpeg.
   */
  convertMode: ConvertMode;
  /**
   * The largest file one conversion may write (CONVERT_OUTPUT_MAX_BYTES, default 2 GiB, both
   * modes). Bigger outputs fail the job, so a conversion never fills its scratch volume.
   */
  convertOutputMaxBytes: number;

  /**
   * Pre-upload secret redaction on text pastes, updates, and text attachments
   * (PASTE_SECRET_REDACTION_ENABLED, paste#76). Default false until the 1-day trial is
   * enabled; flip back to false for instant rollback.
   */
  secretRedactionEnabled: boolean;

  /**
   * Optional private plain-HTTP port for Prometheus /metrics exposition (METRICS_PORT).
   * Unset disables the metrics listener. Never exposed on the public HTTP listener.
   */
  metricsPort?: number;
}

/** CONVERT_OUTPUT_MAX_BYTES' default. */
export const CONVERT_OUTPUT_MAX_DEFAULT = 2 * 1024 ** 3;

export type ConvertMode = 'inline' | 'worker';

/** Zitadel sign-in settings. Secrets: never log these. */
export interface ZitadelConfig {
  issuer: string; // ZITADEL_ISSUER, an https origin exactly as tokens carry it in `iss`
  clientId: string; // ZITADEL_CLIENT_ID
  clientSecret: string; // ZITADEL_CLIENT_SECRET
  /** ZITADEL_USERS: Zitadel user id -> the id of the same person's GitLab account in Paste. */
  users: ReadonlyMap<string, string>;
  /** ZITADEL_PROJECT_ID, the audience of agents' tokens; '' turns agent sign-in off. */
  projectId: string;
  /** ZITADEL_AGENTS: an agent's Zitadel machine user id -> its Paste user id (local:<name>). */
  agents: ReadonlyMap<string, string>;
}

/** S3-compatible object store settings. Secrets: never log these. */
export interface S3Config {
  endpoint: string; // S3_ENDPOINT, e.g. "https://fsn1.your-objectstorage.com"
  region: string; // S3_REGION
  bucket: string; // S3_BUCKET
  accessKeyId: string; // S3_ACCESS_KEY_ID or S3_ACCESS_KEY_ID_FILE
  secretAccessKey: string; // S3_SECRET_ACCESS_KEY or S3_SECRET_ACCESS_KEY_FILE
  forcePathStyle: boolean; // S3_FORCE_PATH_STYLE, default false
}

type Env = Record<string, string | undefined>;

function getenv(env: Env, key: string, def: string): string {
  const v = env[key];
  return v ? v : def;
}

function getenvBool(env: Env, key: string, def: boolean): boolean {
  const v = env[key];
  if (!v) return def;
  switch (v.toLowerCase()) {
    case '1': case 'true': case 'yes': case 'on':
      return true;
  }
  return false;
}

/**
 * A secret from KEY, or from the file named by KEY_FILE (a mounted secret),
 * with one trailing newline removed. Errors name the variable, never a value.
 */
function getenvSecret(env: Env, key: string): string {
  const direct = env[key] ?? '';
  const file = env[`${key}_FILE`] ?? '';
  if (direct !== '' && file !== '') throw new Error(`set ${key} or ${key}_FILE, not both`);
  if (file === '') return direct;
  try {
    return fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '');
  } catch (e) {
    throw new Error(`${key}_FILE: cannot read ${JSON.stringify(file)} (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
  }
}

/** strconv.ParseInt(v, 10, 64) with Go's error text. */
function parseInt64(v: string): number {
  if (!/^[+-]?[0-9]+$/.test(v)) {
    throw new Error(`strconv.ParseInt: parsing ${JSON.stringify(v)}: invalid syntax`);
  }
  const n = BigInt(v);
  if (n > 9223372036854775807n || n < -9223372036854775808n) {
    throw new Error(`strconv.ParseInt: parsing ${JSON.stringify(v)}: value out of range`);
  }
  return Number(n);
}

const unitMs: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  'µs': 1e-3, // U+00B5
  'μs': 1e-3, // U+03BC
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
};

/**
 * Port of Go's time.ParseDuration, returning milliseconds (may be
 * fractional for sub-millisecond inputs). Accepts e.g. "168h", "1h30m",
 * "1.5h", "300ms", "-2m", "0". Error text matches Go.
 */
export function parseGoDuration(s: string): number {
  const orig = s;
  const bad = () => new Error(`time: invalid duration ${JSON.stringify(orig)}`);
  let neg = false;
  if (s !== '' && (s[0] === '-' || s[0] === '+')) {
    neg = s[0] === '-';
    s = s.slice(1);
  }
  if (s === '0') return 0;
  if (s === '') throw bad();
  let total = 0;
  while (s !== '') {
    const m = /^([0-9]*)(\.([0-9]*))?/.exec(s)!;
    const intPart = m[1];
    const frac = m[3] ?? '';
    if (intPart === '' && frac === '') throw bad(); // no digits
    if (intPart === '' && m[2] === undefined) throw bad();
    s = s.slice(m[0].length);
    const um = /^[^0-9.]*/.exec(s)!;
    const unit = um[0];
    if (unit === '') throw new Error(`time: missing unit in duration ${JSON.stringify(orig)}`);
    const mult = unitMs[unit];
    if (mult === undefined) {
      throw new Error(`time: unknown unit ${JSON.stringify(unit)} in duration ${JSON.stringify(orig)}`);
    }
    s = s.slice(unit.length);
    total += Number(`${intPart || '0'}.${frac || '0'}`) * mult;
  }
  // Go limits to int64 nanoseconds (~292 years).
  if (total * 1e6 > 9223372036854775807) throw bad();
  return neg ? -total : total;
}

/**
 * Approximates Go's url.Parse error conditions (it is extremely lenient):
 * ASCII control characters, invalid percent escapes, and a leading ':'
 * ("missing protocol scheme").
 */
function goUrlParseError(raw: string): string | null {
  if (/[\x00-\x1f\x7f]/.test(raw)) return 'net/url: invalid control character in URL';
  if (raw.startsWith(':')) return 'missing protocol scheme';
  const bad = /%(?![0-9a-fA-F]{2})/.exec(raw);
  if (bad) return `invalid URL escape ${JSON.stringify(raw.slice(bad.index, bad.index + 3))}`;
  return null;
}

/** Go: Config.Validate. Throws on the first problem, with Go's message. */
export function validateConfig(c: Config): void {
  if (c.publicUrl === '') throw new Error('PUBLIC_URL required');
  const urlErr = goUrlParseError(c.publicUrl);
  if (urlErr) throw new Error(`PUBLIC_URL: parse ${JSON.stringify(c.publicUrl)}: ${urlErr}`);
  if (c.dataDir === '') throw new Error('DATA_DIR required');
  if (c.sessionSecret === '') throw new Error('SESSION_SECRET required (>= 32 bytes)');
  // Go's len() counts bytes, not UTF-16 code units.
  if (Buffer.byteLength(c.sessionSecret, 'utf8') < 32) {
    throw new Error('SESSION_SECRET must be at least 32 bytes');
  }
  validateObjectStore(c);
  validateConvertMode(c);
  validateZitadel(c);
  validateOidc(c);
  validateObservatory(c);
}

/** "zitadelId=gitlabId,..." as a map. Throws on anything else, so a typo never drops someone silently. */
export function parseZitadelUsers(value: string): Map<string, string> {
  const users = new Map<string, string>();
  for (const entry of value.split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d+)=(\d+)$/.exec(entry);
    if (!m || users.has(m[1])) throw new Error('ZITADEL_USERS must list zitadelId=gitlabId pairs, each Zitadel id once');
    users.set(m[1], m[2]);
  }
  return users;
}

/** "machineUserId=local:<name>,..." as a map; only accounts Paste itself keeps, never a person's. */
export function parseZitadelAgents(value: string): Map<string, string> {
  const agents = new Map<string, string>();
  for (const entry of value.split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d+)=(local:[\w.-]+)$/.exec(entry);
    if (!m || agents.has(m[1])) throw new Error('ZITADEL_AGENTS must list machineUserId=local:name pairs, each machine user once');
    agents.set(m[1], m[2]);
  }
  return agents;
}

/** Zitadel settings are all set or all absent, and need GitLab sign-in, whose accounts they open. */
export function validateZitadel(c: Pick<Config, 'zitadel' | 'gitlabSignIn' | 'gitlabClientId' | 'gitlabClientSecret'>): void {
  const z = c.zitadel;
  const settings = {
    ZITADEL_ISSUER: z.issuer !== '', ZITADEL_CLIENT_ID: z.clientId !== '',
    ZITADEL_CLIENT_SECRET: z.clientSecret !== '', ZITADEL_USERS: z.users.size > 0,
  };
  const missing = Object.entries(settings).filter(([, set]) => !set).map(([name]) => name);
  const agents = z.agents.size > 0;
  if (agents !== (z.projectId !== '')) throw new Error('Set both ZITADEL_AGENTS and ZITADEL_PROJECT_ID, or neither');
  if (missing.length === 4 && !agents) {
    // Without this check nobody could sign in.
    if (!c.gitlabSignIn) throw new Error('GITLAB_SIGN_IN=false needs the Zitadel settings');
    return;
  }
  if (missing.length) throw new Error(`Zitadel settings are incomplete: set ${missing.join(', ')}, or none of them`);
  const url = URL.canParse(z.issuer) ? new URL(z.issuer) : null;
  if (url?.protocol !== 'https:' || url.origin !== z.issuer) throw new Error('ZITADEL_ISSUER must be an https origin without a path');
  if (c.gitlabClientId === '' || c.gitlabClientSecret === '') throw new Error('ZITADEL_ISSUER needs GITLAB_CLIENT_ID and GITLAB_CLIENT_SECRET');
}

/** CONVERT_MODE must be "inline" or "worker". */
export function validateConvertMode(c: Pick<Config, 'convertMode'>): void {
  if (c.convertMode !== 'inline' && c.convertMode !== 'worker') {
    throw new Error(`CONVERT_MODE must be "inline" or "worker", got ${JSON.stringify(c.convertMode)}`);
  }
}

/** Whether any S3 setting (besides S3_FORCE_PATH_STYLE) is set. */
export function s3SettingsPresent(c: Pick<Config, 's3'>): boolean {
  const s = c.s3;
  return s.endpoint !== '' || s.region !== '' || s.bucket !== '' || s.accessKeyId !== '' || s.secretAccessKey !== '';
}

/**
 * OBJECT_STORE and the S3 settings, which must be complete when
 * OBJECT_STORE=s3 and, with 'fs', either complete or absent (partial
 * settings are a mistake, not a choice). Separate from validateConfig so
 * the operator CLIs can check just this. Names what is missing, never a
 * value.
 */
export function validateObjectStore(c: Pick<Config, 'objectStore' | 's3'>): void {
  if (c.objectStore !== 'fs' && c.objectStore !== 's3') {
    throw new Error(`OBJECT_STORE must be "fs" or "s3", got ${JSON.stringify(c.objectStore)}`);
  }
  if (c.objectStore !== 's3' && !s3SettingsPresent(c)) return;
  const missing: string[] = [];
  if (c.s3.endpoint === '') missing.push('S3_ENDPOINT');
  if (c.s3.region === '') missing.push('S3_REGION');
  if (c.s3.bucket === '') missing.push('S3_BUCKET');
  if (c.s3.accessKeyId === '') missing.push('S3_ACCESS_KEY_ID');
  if (c.s3.secretAccessKey === '') missing.push('S3_SECRET_ACCESS_KEY');
  if (missing.length) {
    throw new Error(c.objectStore === 's3'
      ? `OBJECT_STORE=s3 requires ${missing.join(', ')}`
      : `S3 settings are incomplete: set ${missing.join(', ')}, or none of them`);
  }
  let u: URL;
  try {
    u = new URL(c.s3.endpoint);
  } catch {
    throw new Error('S3_ENDPOINT must be an http(s) URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('S3_ENDPOINT must be an http(s) URL');
}

/**
 * The setting a configuration error names (its first UPPER_SNAKE word), for the startup log.
 * The message itself can carry a value, so only this name is logged.
 */
export function configKey(e: unknown): string | undefined {
  return e instanceof Error ? /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/.exec(e.message)?.[1] : undefined;
}

/** Whether OAuth/OIDC credentials are present (false = single-user open mode). */
export function oauthConfigured(c: Config): boolean {
  return (c.gitlabClientId !== '' && c.gitlabClientSecret !== '') || c.oidc.issuer !== '';
}

/**
 * Go: config.Load. Reads env (default process.env), throws on a parse
 * error and, unless opts.validate === false, on a validation error.
 */
export function loadConfig(env: Env = process.env, opts: { validate?: boolean } = {}): Config {
  const c: Config = {
    listen: getenv(env, 'LISTEN', ':8080'),
    publicUrl: getenv(env, 'PUBLIC_URL', 'http://localhost:8080'),
    trustProxy: getenvBool(env, 'TRUST_PROXY', false),
    dataDir: getenv(env, 'DATA_DIR', './data'),
    maxBody: 0,
    tokenExpiryDays: tokenExpiryDays(env),
    // The live issuer: production sets PUBLIC_URL and not GITLAB_URL, so
    // this default IS the authorization server. See Go config.go.
    gitlabUrl: getenv(env, 'GITLAB_URL', 'https://gitlab.example'),
    gitlabSignIn: getenvBool(env, 'GITLAB_SIGN_IN', true),
    gitlabClientId: env.GITLAB_CLIENT_ID ?? '',
    gitlabClientSecret: env.GITLAB_CLIENT_SECRET ?? '',
    allowedUsers: [],
    zitadel: {
      issuer: env.ZITADEL_ISSUER ?? '',
      clientId: env.ZITADEL_CLIENT_ID ?? '',
      clientSecret: env.ZITADEL_CLIENT_SECRET ?? '',
      users: parseZitadelUsers(env.ZITADEL_USERS ?? ''),
      projectId: env.ZITADEL_PROJECT_ID ?? '',
      agents: parseZitadelAgents(env.ZITADEL_AGENTS ?? ''),
    },
    oidc: parseOidcConfig(env, getenvSecret),
    observatory: parseObservatoryConfig(env),
    sessionSecret: env.SESSION_SECRET ?? '',
    adminUsername: getenv(env, 'PASTE_ADMIN_USERNAME', 'local-admin'),
    adminBootstrapToken: env.PASTE_ADMIN_BOOTSTRAP_TOKEN ?? '',
    objectStore: getenv(env, 'OBJECT_STORE', 'fs').trim().toLowerCase(),
    s3: {
      endpoint: env.S3_ENDPOINT ?? '',
      region: env.S3_REGION ?? '',
      bucket: env.S3_BUCKET ?? '',
      accessKeyId: getenvSecret(env, 'S3_ACCESS_KEY_ID'),
      secretAccessKey: getenvSecret(env, 'S3_SECRET_ACCESS_KEY'),
      forcePathStyle: getenvBool(env, 'S3_FORCE_PATH_STYLE', false),
    },
    convertMode: getenv(env, 'CONVERT_MODE', 'inline').trim().toLowerCase() as ConvertMode,
    convertOutputMaxBytes: CONVERT_OUTPUT_MAX_DEFAULT,
    secretRedactionEnabled: getenvBool(env, 'PASTE_SECRET_REDACTION_ENABLED', false),
  };
  const mp = env.METRICS_PORT?.trim();
  if (mp) {
    if (!/^\d+$/.test(mp)) {
      throw new Error('METRICS_PORT must be an integer between 1 and 65535');
    }
    const port = Number(mp);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('METRICS_PORT must be an integer between 1 and 65535');
    }
    c.metricsPort = port;
  }
  const outMax = env.CONVERT_OUTPUT_MAX_BYTES;
  if (outMax) {
    let n: number;
    try {
      n = parseInt64(outMax);
    } catch (e) {
      throw new Error(`CONVERT_OUTPUT_MAX_BYTES: ${(e as Error).message}`);
    }
    if (n <= 0) throw new Error('CONVERT_OUTPUT_MAX_BYTES must be a positive number of bytes');
    c.convertOutputMaxBytes = n;
  }

  const mb = env.MAX_BODY_BYTES;
  if (mb) {
    try {
      c.maxBody = parseInt64(mb);
    } catch (e) {
      throw new Error(`MAX_BODY_BYTES: ${(e as Error).message}`);
    }
  } else {
    // 400 MiB — fits a 300 MiB raw video uploaded via MCP (base64 +33%).
    c.maxBody = 400 * 1024 * 1024;
  }

  // DEFAULT_EXPIRY is no longer read (paste#11): API and MCP creates default to 90 days
  // (api/expiry.ts DEFAULT_EXPIRY_MS) and the web form preselects 30. A deployment that still
  // sets it is unaffected.

  const au = env.ALLOWED_USERS;
  if (au) {
    for (let u of au.split(',')) {
      u = u.trim();
      if (u !== '') c.allowedUsers.push(u);
    }
  }

  if (opts.validate !== false) validateConfig(c);
  return c;
}

/** LOG_LEVEL trimmed (empty when unset); logging.ts validates against pino levels. */
export function readLogLevel(env: Env = process.env): string {
  return env.LOG_LEVEL?.trim() ?? '';
}

/** FFMPEG_PATH, default 'ffmpeg'. */
export function readFfmpegPath(env: Env = process.env): string {
  return env.FFMPEG_PATH || 'ffmpeg';
}

/** FFPROBE_PATH, default 'ffprobe'. */
export function readFfprobePath(env: Env = process.env): string {
  return env.FFPROBE_PATH || 'ffprobe';
}

/** CONVERT_SCRATCH_DIR, default <tmpdir>/paste-convert. */
export function readConvertScratchDir(env: Env = process.env): string {
  return env.CONVERT_SCRATCH_DIR || path.join(os.tmpdir(), 'paste-convert');
}

/** Whether PASTE_PURGE=off disables expired-paste purge and conversion resume (restore drills). */
export function isPurgeDisabled(env: Env = process.env): boolean {
  return env.PASTE_PURGE === 'off';
}

/** WORKER_HEARTBEAT_FILE, default <tmpdir>/paste-worker.alive. */
export function workerHeartbeatFile(env: Env = process.env): string {
  return env.WORKER_HEARTBEAT_FILE || path.join(os.tmpdir(), 'paste-worker.alive');
}

export interface WorkerEnvConfig {
  config: Config;
  heartbeatMs: number;
  heartbeatFile: string;
  purgeOff: boolean;
}

function positiveIntMs(env: Env, key: string, def: number): number {
  const v = env[key];
  if (!v) return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${key} must be a positive whole number of milliseconds`);
  return n;
}

/** Worker process settings: dataDir, object store, heartbeat cadence/path, and drill mode. */
export function loadWorkerConfig(env: Env = process.env, opts: { heartbeatMs?: number } = {}): WorkerEnvConfig {
  // The worker needs the data directory and the object store, not the web's session secret or OAuth.
  const config = loadConfig(env, { validate: false });
  if (config.dataDir === '') throw new Error('DATA_DIR required');
  validateObjectStore(config);
  return {
    config,
    heartbeatMs: opts.heartbeatMs ?? positiveIntMs(env, 'WORKER_HEARTBEAT_MS', 10_000),
    heartbeatFile: workerHeartbeatFile(env),
    purgeOff: env.PASTE_PURGE === 'off',
  };
}
